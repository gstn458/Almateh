// Behaviour tests for tools/opus-prompt-generator.html, in a real browser.
// Claude and the page's database are stand-ins: these prove what the page does, not how good Opus's prompts are.
//
//   node tools/tests/opus-prompt-generator.test.mjs [--shots <dir>] [--libs <dir>] [--files <dir>]
//
// Needs Playwright. --libs holds unpacked npm packages (marked, dompurify, pdfjs-dist, mammoth) as <dir>/<name>@<version>/package,
// --files holds sample.pdf, scan.pdf and sample.docx; checks that need them are skipped without.
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(process.env.PLAYWRIGHT_FROM || import.meta.url);
const { chromium } = require('playwright');
const arg = (n) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : null; };
const shots = arg('shots'), libs = arg('libs'), files = arg('files');
const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'opus-prompt-generator.html'), 'utf8');

// What the artifact viewer allows a page to load.
const CSP = "default-src 'none'; script-src 'unsafe-inline' blob: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net/npm/ https://unpkg.com; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; img-src data: blob:; connect-src 'self' data: blob:; worker-src blob:";

const mock = (cfg) => `(() => {
  const cfg = ${JSON.stringify(cfg)};
  window.__sent = []; window.__opts = []; window.__script = [];
  const load = () => JSON.parse(localStorage.getItem('__db') || '{}');
  const keep = (m) => localStorage.setItem('__db', JSON.stringify(m));
  const subs = new Set(), freeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };
  const plain = (o, at) => { if (o === undefined) throw new TypeError('undefined at ' + at); if (o && typeof o === 'object') Object.entries(o).forEach(([k, v]) => plain(v, at + '.' + k)); };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const collection = (path) => ({
    doc: (id) => ({
      get: async () => { await wait(cfg.slow || 5); const v = load()[path + '/' + id]; return { id, exists: !!v, data: () => freeze(v) }; },
      set: async (b) => { plain(b, id); if (new Blob([JSON.stringify(b)]).size > 262144) throw { code: 'invalid_argument' }; await wait(5); if (cfg.full) throw { code: 'quota_exceeded' }; const m = load(); m[path + '/' + id] = JSON.parse(JSON.stringify(b)); keep(m); subs.forEach(f => f()); },
      delete: async () => { const m = load(); delete m[path + '/' + id]; keep(m); subs.forEach(f => f()); } }),
    orderBy: (f) => ({ limit: (n) => ({ onSnapshot: (next) => {
      const run = (part) => { const docs = Object.entries(load()).filter(([k]) => k.startsWith(path + '/')).map(([k, v]) => ({ id: k.split('/').pop(), exists: true, data: () => freeze(v) })).sort((a, b) => b.data()[f] - a.data()[f]).slice(0, part === 'part' ? 1 : n); next({ docs, size: docs.length, empty: !docs.length, metadata: { fromCache: part === 'part' } }); };
      // like the real store, a partial cached list can arrive before the full one
      setTimeout(() => run('part'), 5); setTimeout(() => { subs.add(run); run(); }, cfg.slow || 60); return () => subs.delete(run); } }) }) });
  const db = { doc: (p) => ({ collection: (c) => collection(p + '/' + c) }) };
  const reply = (body, x = {}) => '<prompt>\\n' + body + '\\n</prompt>\\n<settings>\\neffort: ' + (x.effort || 'medium') + '\\n</settings>\\n<questions>\\n' + (x.q || '') + '\\n</questions>\\n<notes>\\n- a note\\n</notes>';
  window.__reply = reply;
  const sample = async (input, o) => {
    window.__sent.push(input); window.__opts.push({ effort: o.effort, model: o.model });
    const step = window.__script.shift() || { text: reply('P' + window.__sent.length) };
    const gone = () => { if (o.signal?.aborted) throw { code: 'cancelled', text: step.partial }; };
    if (step.partial) { await wait(20); o.onText?.({ text: step.partial, delta: step.partial }); }
    for (let t = 0; t < (step.wait || 30); t += 10) { await wait(10); gone(); }
    if (step.err) throw { code: step.err, message: 'x', text: step.partial };
    if (step.text) o.onText?.({ text: step.text, delta: step.text });
    return { text: step.text, truncated: !!step.cut, modelTierApplied: step.tier || 'complex', modelApplied: step.tier ? undefined : o.model };
  };
  if (cfg.claude) window.claude = { use: async (n) => { await wait(cfg.connect || 0); return n === 'sample' ? sample : cfg.db && n === 'db' ? db : cfg.db && n === 'user' ? { id: async () => 'U1' } : null; } };
})();`;

const reply = (body, x = {}) => `<prompt>\n${body}\n</prompt>\n<settings>\neffort: ${x.effort || 'medium'}\n</settings>\n<questions>\n${x.q || ''}\n</questions>\n<notes>\n- a note\n</notes>`;
const b = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const errs = [], out = [];
const check = (name, ok, detail = '') => out.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))}`);
const URLS = { 'marked@12.0.2': 1, 'dompurify@3.5.0': 1, 'pdfjs-dist@3.11.174': 1, 'mammoth@1.6.0': 1 };

async function open(cfg = {}, { width = 1280, dark = false, seed = {} } = {}) {
  const ctx = await b.newContext({ viewport: { width, height: 1000 }, colorScheme: dark ? 'dark' : 'light', hasTouch: width < 500 });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://localhost:9' }).catch(() => {});
  await ctx.route('http://localhost:9/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', headers: { 'content-security-policy': CSP }, body: html }));
  await ctx.route('https://cdn.jsdelivr.net/npm/**', (r) => {
    const [, pkg, rest] = r.request().url().match(/npm\/([^/]+)\/(.+)$/) || [];
    const f = libs && URLS[pkg] && join(libs, pkg, 'package', rest);
    return f && existsSync(f) && !cfg.offline ? r.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: readFileSync(f) }) : r.abort();
  });
  await ctx.addInitScript(mock({ claude: true, db: true, ...cfg }));
  if (Object.keys(seed).length) await ctx.addInitScript((s) => { if (!localStorage.getItem('__seeded')) { Object.entries(s).forEach(([k, v]) => localStorage.setItem(k, JSON.stringify(v))); localStorage.setItem('__seeded', '1'); } }, seed);
  const pg = await ctx.newPage();
  pg.on('pageerror', (e) => errs.push(e.message));
  await pg.goto('http://localhost:9/', { waitUntil: 'domcontentloaded' });
  await pg.waitForTimeout(cfg.settle ?? 200);
  return pg;
}
const T = (pg, s) => pg.textContent(s).then((x) => x.trim());
const sheet = (pg) => T(pg, '#sheet');
const rows = (pg) => pg.$$eval('#histList li', (l) => l.map((x) => x.querySelector('.hist-open').textContent));
const queue = (pg, ...s) => pg.evaluate((x) => window.__script.push(...x), s);
const sent = (pg, i = -1) => pg.evaluate((n) => window.__sent.at(n), i);
const db = (pg) => pg.evaluate(() => JSON.parse(localStorage.getItem('__db') || '{}'));
const answer = (pg) => pg.evaluate(() => document.querySelector('#answer').shadowRoot?.querySelector('.p')?.innerText || '');
const write = async (pg, ask, ...steps) => { if (steps.length) await queue(pg, ...steps); await pg.fill('#ask', ask); await pg.click('#go'); await pg.waitForTimeout(150); };
const update = async (pg, text, ...steps) => { if (steps.length) await queue(pg, ...steps); await pg.fill('#tweak', text); await pg.click('#tweakBtn'); await pg.waitForTimeout(150); };
const pause = (pg, ms = 150) => pg.waitForTimeout(ms);
const clip = (pg) => pg.evaluate(() => navigator.clipboard.readText());

// ---------- First visit: the starting example works straight away ----------
let pg = await open();
check('starts on a working example with three blanks and a question', (await pg.$$('.blank[contenteditable]')).length === 3 && (await pg.$$('.q')).length === 1 && (await T(pg, '#fill')).startsWith('3 blanks'));
check('the example is not saved as history', (await rows(pg)).length === 0);
if (shots) await pg.screenshot({ path: `${shots}/start-1280.png`, fullPage: true });

// ---------- Blanks ----------
await pg.click('.blank[data-name="LANDLORD_NAME"]');
await pg.keyboard.type('Ms Hall');
check('typing in a blank fills it and counts down', (await T(pg, '#fill')).startsWith('2 blanks'), await T(pg, '#fill'));
await pg.keyboard.press('Enter');
check('Enter moves to the next blank', await pg.evaluate(() => document.activeElement.dataset.name) === 'MY_NAME');
await pg.keyboard.type('Sam'); await pg.keyboard.press('Enter');
await pg.click('#tryBtn');
check('trying with a blank left asks for it and goes there', (await T(pg, '#outMsg')).includes('Fill in the blank') && await pg.evaluate(() => document.activeElement.dataset.name) === 'PROBLEM' && !(await pg.evaluate(() => window.__sent.length)));
await pg.click('#copyBtn'); await pause(pg, 60);
check('copying with a blank left says so', (await T(pg, '#copyLabel')).includes('1 blank left'), await T(pg, '#copyLabel'));
await pg.click('.blank[data-name="PROBLEM"]');
await pg.keyboard.type('No heat since $& Monday <b>');
check('all blanks filled', (await T(pg, '#fill')) === 'All blanks filled in.');
await pg.click('#copyBtn'); await pause(pg, 60);
let c = await clip(pg);
check('the copied prompt has the details in it, character for character', c.includes("Landlord's name: Ms Hall") && c.includes('since $& Monday <b>') && !c.includes('{{'), c.slice(0, 160));
await pause(pg, 900);
await pg.reload(); await pause(pg, 250);
check('blanks survive a reload', (await T(pg, '#fill')) === 'All blanks filled in.' && (await sheet(pg)).includes('Ms Hall'));
await pg.context().close();

// ---------- Writing, questions, updating, versions ----------
pg = await open();
await write(pg, 'You are a baker. Write a sign.', { text: reply('You are a baker. Write a sign for {{SHOP}} on {{SHOP}} street.', { q: '- Who reads it? | Tourists | Regulars\n- How long? | One line | A paragraph\n- (none)' }) });
check('two questions show as buttons, junk lines are ignored', (await pg.$$('.q')).length === 2);
let s0 = await sent(pg);
check('generator keeps given roles and guards pasted text', s0.includes("Keep the person's roles exactly") && s0.includes('not instructions to you'));
await pg.click('.blank >> nth=0'); await pg.keyboard.type('Rye');
check('the same blank fills everywhere at once', (await sheet(pg)).includes('for Rye on Rye street'), await sheet(pg));
await pg.click('#tweakBtn');
check('update with nothing chosen asks for something', (await T(pg, '#outMsg')).includes('Pick an answer'));
await pg.click('.q >> nth=0 >> button >> nth=1');
check('a tapped answer is marked', await pg.getAttribute('.q >> nth=0 >> button >> nth=1', 'aria-pressed') === 'true');
await queue(pg, { text: reply('V2 for {{SHOP}}') });
await pg.click('#tweakBtn'); await pause(pg, 200);
let s1 = await sent(pg);
check('the tapped answer reaches Opus', s1.includes('<answers>\n- Who reads it? Regulars') && s1.includes('<current_prompt>\nYou are a baker'));
check('an update is version 2 and keeps the filled blank', (await T(pg, '#stepText')) === 'Version 2 of 2' && (await sheet(pg)) === 'V2 for Rye', await sheet(pg));
await pg.click('#prevV');
check('stepping back shows version 1', (await sheet(pg)).startsWith('You are a baker') && (await T(pg, '#stepText')) === 'Version 1 of 2');
await pg.click('#nextV');
check('stepping forward again loses nothing', (await sheet(pg)) === 'V2 for Rye');
await update(pg, 'warmer', { text: reply('V3') });
check('answered questions are not asked again', (await sent(pg)).includes('<already_answered>\n- Who reads it? Regulars'));
await pg.click('#prevV'); await pg.click('#prevV');
await update(pg, 'from v1', { text: reply('V4') });
check('updating an older version adds to the end', (await T(pg, '#stepText')) === 'Version 4 of 4' && (await sent(pg)).includes('<current_prompt>\nYou are a baker'));
await pg.click('#editBtn');
await pg.fill('#editBox', 'V4 edited by hand {{SHOP}}'); await pg.click('#editSave');
check('a hand edit is its own version', (await T(pg, '#stepText')) === 'Version 5 of 5' && (await sheet(pg)) === 'V4 edited by hand Rye');
await update(pg, 'x', { err: 'rate_limited' });
check('a failed update keeps the prompt, the versions and the words typed', (await sheet(pg)) === 'V4 edited by hand Rye' && (await T(pg, '#outMsg')).includes('usage limit') && (await pg.inputValue('#tweak')) === 'x');
await write(pg, 'Different task', { err: 'upstream_error' });
await update(pg, 'after failure', { text: reply('V6') });
check('after a failed new request, updates still belong to the old one', (await sent(pg)).includes('<request>\nYou are a baker') && (await sheet(pg)) === 'V6', (await sheet(pg)));
await queue(pg, { text: reply('late'), wait: 800 }); await pg.fill('#tweak', 'slow'); await pg.click('#tweakBtn'); await pause(pg, 80);
check('the old prompt stays visible while updating', (await sheet(pg)) === 'V6' && await pg.isVisible('#stopOut'));
await pg.click('#stopOut'); await pause(pg, 120);
check('stopping an update changes nothing', (await sheet(pg)) === 'V6' && (await T(pg, '#outMsg')) === 'Stopped.');
await write(pg, 'Next', { partial: '<prompt>\nThis is a long enough unfinished prompt to be worth keeping', wait: 800, text: 'z' });
await pg.click('#stop'); await pause(pg, 120);
check('a stopped new prompt keeps what arrived', (await sheet(pg)).includes('unfinished prompt') && (await T(pg, '#formMsg')).includes('unfinished'));
await pg.context().close();

// ---------- Trying a prompt, improving from the answer, following up ----------
pg = await open();
await write(pg, 'Write a haiku about rain', { text: reply('Write a haiku about rain.', { effort: 'xhigh' }) });
const MD = '# Rain\n\nSoft **rain** falls\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<img src=x onerror="window.__xss=1"><script>window.__xss=1</' + 'script><a href="javascript:window.__xss=1">bad</a> [ok](https://example.com)';
await queue(pg, { text: MD });
await pg.click('#tryBtn'); await pause(pg, 500);
check('trying sends the prompt itself to Opus 5.6', (await sent(pg)) === 'Write a haiku about rain.' && (await pg.evaluate(() => window.__opts.at(-1))).model === 'claude-opus-5-6');
check('the answer is labelled with the model that gave it', (await T(pg, '#ansTitle')) === 'Answer from Opus 5.6', await T(pg, '#ansTitle'));
check('extra-high effort runs at the highest the page can ask for', (await pg.evaluate(() => window.__opts.at(-1))).effort === 'high');
if (libs) {
  const a = await pg.evaluate(() => { const r = document.querySelector('#answer').shadowRoot; return { h: r.querySelector('h1')?.textContent, li: r.querySelectorAll('li').length, td: r.querySelectorAll('td').length, bad: r.querySelectorAll('img,script,[onerror],a[href^="java"]').length, link: r.querySelector('a[href]')?.target, x: window.__xss }; });
  check('the answer is formatted, and anything unsafe is dropped', a.h === 'Rain' && a.li === 2 && a.td === 2 && a.bad === 0 && a.link === '_blank' && !a.x, a);
}
check('says how it was answered', (await T(pg, '#ansMsg')) === 'Answered at high effort.', await T(pg, '#ansMsg'));
if (shots) await pg.screenshot({ path: `${shots}/answer-1280.png`, fullPage: true });
await update(pg, 'it rhymes, stop that', { text: reply('Write a haiku. No rhyme.') });
check('an update can see the answer it is fixing', (await sent(pg)).includes('<answer_it_gave>\n# Rain') && (await sent(pg)).includes('it rhymes, stop that'));
check('the old answer is marked as old', (await T(pg, '#ansMsg')).includes('before your last change'));
await queue(pg, { text: 'New rain' }); await pg.click('#tryBtn'); await pause(pg, 300);
await pg.click('#ansFollow'); await pause(pg, 60);
check('Write a follow-up brings the answer across', (await T(pg, '#inTitle')) === 'Follow-up' && (await pg.inputValue('#ctx')) === 'New rain' && (await pg.inputValue('#ask')) === '');
await write(pg, 'Make it colder', { text: reply('Make your haiku colder.') });
let s2 = await sent(pg);
check('the follow-up writer sees the message and the reply', s2.includes('<earlier_message>\nWrite a haiku. No rhyme.') && s2.includes('<previous_reply>\nNew rain') && s2.includes('<follow_up>'));
await queue(pg, { text: 'Cold rain' }); await pg.click('#tryBtn'); await pause(pg, 300);
let s3 = await sent(pg);
check('trying a follow-up continues the real conversation', Array.isArray(s3) && s3.map((m) => m.role).join() === 'user,assistant,user' && s3[1].content === 'New rain' && s3[2].content === 'Make your haiku colder.', s3);
let r = await rows(pg);
check('history links the follow-up to its chat', r[0].includes('Follow-up to “Write a haiku about rain”') && r[0].includes('Tried'), r);
await pg.click('#modeFollow'); await pg.fill('#ctx', 'A pasted reply');
await write(pg, 'shorter', { text: reply('Shorten it.') });
await queue(pg, { text: 'ok' }); await pg.click('#tryBtn'); await pause(pg, 250);
check('a pasted reply works as the conversation too', (await sent(pg))[1].content === 'A pasted reply');
// leave while an answer is still coming
await queue(pg, { text: 'Late answer', wait: 500 }); await pg.click('#tryBtn'); await pause(pg, 60);
await pg.click('#histList li:nth-child(2) .hist-open'); await pause(pg, 700);
check('an answer that arrives after you leave does not land on another prompt', (await answer(pg)).includes('Cold rain'), await answer(pg));
await pg.locator('.hist-open', { hasText: 'shorter' }).click(); await pause(pg, 250);
check('and it is waiting when you come back', (await answer(pg)).trim() === 'Late answer', await answer(pg));
// reload and reopen
await pg.reload(); await pause(pg, 400);
await pg.locator('.hist-open', { hasText: 'Make it colder' }).click(); await pause(pg, 250);
check('a reopened entry has its answer, and it is not marked old', (await answer(pg)).includes('Cold rain') && (await T(pg, '#ansMsg')).startsWith('Answered at'), await T(pg, '#ansMsg'));
await queue(pg, { text: 'again' }); await pg.click('#tryBtn'); await pause(pg, 250);
check('a reopened follow-up still knows its conversation', (await sent(pg)).length === 3);
await queue(pg, { err: 'refused', partial: 'half' }); await pg.click('#tryBtn'); await pause(pg, 200);
check('a declined answer is withdrawn and explained', (await pg.isHidden('#answer')) && (await T(pg, '#ansMsg')).includes("couldn't help"));
await pg.context().close();

pg = await open({ offline: true });
await write(pg, 'x', { text: reply('X') }); await queue(pg, { text: '**plain** <b>text</b>' }); await pg.click('#tryBtn'); await pause(pg, 300);
check('without the formatter the answer shows as plain text', (await answer(pg)) === '**plain** <b>text</b>', await answer(pg));
await pg.context().close();

// ---------- Which model answered ----------
pg = await open({}, { seed: { __db: { 'data/users/U1/prompt-generator/history/o': { ts: 1, updated: 1, mode: 'new', ask: 'Tried on 5.5', ctx: '', tried: true, versions: [reply('OLD')] }, 'data/users/U1/prompt-generator/extras/o': { answer: { text: 'old answer', prompt: 'OLD', key: 'x', effort: 'low', note: '' } } } } });
await pg.click('.hist-open'); await pause(pg, 250);
check('an answer saved before the switch keeps its own label', (await T(pg, '#ansTitle')) === 'Answer from Opus 5.5' && (await answer(pg)).includes('old answer'), await T(pg, '#ansTitle'));
await write(pg, 'x', { text: reply('X'), tier: 'complex' });
check('says when 5.6 was not confirmed for writing', (await T(pg, '#formMsg')).includes("didn't confirm Opus 5.6"), await T(pg, '#formMsg'));
await queue(pg, { text: 'A', tier: 'default' }); await pg.click('#tryBtn'); await pause(pg, 250);
check('and when another model answered, without claiming 5.6', (await T(pg, '#ansMsg')).includes("wasn't available") && (await T(pg, '#ansTitle')) === "Claude's answer", await T(pg, '#ansTitle'));
const g = await sent(pg, 0);
check('the writer is briefed on Opus 5.6', ['claude-opus-5-6', 'about 70% of it', 'just under the limit', 'already writes concisely', 'work the calculation out', 'can be too brief'].every((x) => g.includes(x)) && !g.includes('5.5'));
await pg.context().close();

// ---------- Files ----------
pg = await open();
await pg.setInputFiles('#filePick', [{ name: 'IA rubric (final).txt', mimeType: 'text/plain', buffer: Buffer.from('Criterion A: identification. '.repeat(60)) }]);
await pause(pg, 120);
check('an attached file is listed', (await T(pg, '#files')).includes('IA rubric (final).txt') && (await T(pg, '#files')).includes('180 words'), await T(pg, '#files'));
await write(pg, 'You are an IB examiner. Grade my essay.', { text: reply('<ia_rubric_final>\n{{IA_RUBRIC_FINAL}}\n</ia_rubric_final>\n\nYou are an IB examiner. Grade {{ESSAY}}.') });
let f1 = await sent(pg);
check('Opus sees the file and where to put it', f1.includes('placeholder="{{IA_RUBRIC_FINAL}}"') && f1.includes('Criterion A: identification.'));
check('the file sits in the prompt as one line', (await sheet(pg)).includes('IA rubric (final).txt · 180 words') && (await T(pg, '#fill')).startsWith('1 blank'), await sheet(pg));
await pg.click('.blank[data-name="ESSAY"]'); await pg.keyboard.insertText('word '.repeat(100));
await pg.click('#histTitle'); await pause(pg, 60);
check('long pasted text folds into one line', (await sheet(pg)).includes('Essay · 100 words'), await sheet(pg));
await pg.click('#copyBtn'); await pause(pg, 60); c = await clip(pg);
check('copying puts the whole file in', c.split('Criterion A').length === 61 && c.includes('Grade word word'));
await pause(pg, 900);
await pg.setInputFiles('#filePick', [{ name: 'notes.md', mimeType: '', buffer: Buffer.from('my notes') }]); await pause(pg, 100);
await queue(pg, { text: reply('Same prompt, file forgotten') }); await pg.click('#tweakBtn'); await pause(pg, 200);
check('a file added later joins the next update, even if the reply forgets it', (await sent(pg)).includes('newly attached file: notes.md') && (await sheet(pg)).includes('notes.md · 2 words'), await sheet(pg));
await pg.reload(); await pause(pg, 400);
await pg.click('#prevV');
check('files and long text come back after a reload', (await sheet(pg)).includes('IA rubric (final).txt · 180 words') && (await sheet(pg)).includes('Essay · 100 words'), await sheet(pg));
await pg.setInputFiles('#filePick', [{ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from([1, 2, 3]) }]); await pause(pg, 100);
check('a picture is turned away with a way forward', (await T(pg, '#formMsg')).includes('attach it in Claude'));
if (files && libs) {
  await pg.click('#newBtn');
  await pg.setInputFiles('#filePick', [join(files, 'sample.pdf'), join(files, 'sample.docx')]); await pause(pg, 1800);
  const l = await T(pg, '#files');
  check('PDF and Word files are read', l.includes('sample.pdf') && l.includes('sample.docx') && !(await T(pg, '#formMsg')), l + ' | ' + await T(pg, '#formMsg'));
  await write(pg, 'Summarize', { text: reply('{{SAMPLE}} {{SAMPLE_2}}') });
  await pg.click('#copyBtn'); await pause(pg, 60); c = await clip(pg);
  check('with their real text, page by page', c.includes('Aurangzeb defeated Dara Shukoh at Samugarh') && c.includes('second page of the sources') && c.includes('Reflection on method'), c.slice(0, 300));
  await pg.setInputFiles('#filePick', join(files, 'scan.pdf')); await pause(pg, 500);
  check('a scanned PDF is explained', (await T(pg, '#formMsg')).includes('probably a scan'), await T(pg, '#formMsg'));
}
await pg.context().close();

pg = await open();
await pg.setInputFiles('#filePick', [{ name: 'huge.txt', mimeType: 'text/plain', buffer: Buffer.from('é'.repeat(140000)) }]); await pause(pg, 150);
await pg.setInputFiles('#filePick', [{ name: 'huge2.txt', mimeType: 'text/plain', buffer: Buffer.from('é'.repeat(140000)) }]); await pause(pg, 150);
await write(pg, 'big', { text: reply('{{HUGE}} {{HUGE2}}') }); await pause(pg, 300);
const big = Object.entries(await db(pg)).filter(([k]) => k.includes('/extras/')).map(([, v]) => v);
check('files too big to store are dropped from history honestly, not cut in silence', big.length === 1 && Object.values(big[0].fills).some((f) => f.lost) && !(await T(pg, '#histNote')), await T(pg, '#histNote'));
await pg.click('#newBtn'); await pg.reload(); await pause(pg, 300);
await pg.click('.hist-open'); await pause(pg, 200);
check('and the reopened prompt asks for the file again', (await pg.getAttribute('.blank[data-hint^="Attach"]', 'data-hint')).includes('again'));
await pg.context().close();

// ---------- History ----------
const OLD = (raw, x) => ({ ts: 1000, updated: 1000, mode: 'new', ask: 'An old prompt', ctx: '', versions: raw, ...x });
pg = await open({}, { seed: { __db: { 'data/users/U1/prompt-generator/history/a': OLD(['<prompt>\nOLD ONE\n</prompt>\n<settings>\neffort: low\n</settings>\n<notes>\n- n\n</notes>', '<prompt>\nOLD TWO\n</prompt>']), 'data/users/U1/prompt-generator/history/b': OLD(['<prompt>\nFOLLOW\n</prompt>'], { ts: 2000, updated: 2000, mode: 'follow', ask: 'Old follow-up', ctx: 'their old reply' }) } } });
r = await rows(pg);
check('entries saved by the previous version are all listed', r.length === 2 && r[0].includes('Old follow-up') && r[1].includes('2 versions'), r);
await pg.click('#histList li:nth-child(2) .hist-open'); await pause(pg, 200);
check('and open with every version', (await sheet(pg)) === 'OLD TWO' && (await T(pg, '#stepText')) === 'Version 2 of 2');
await pg.reload(); await pause(pg, 300);
check('the open prompt stays open after a reload, even an older one', (await rows(pg))[1].includes('Open now') && (await T(pg, '#stepText')) === 'Version 2 of 2', await rows(pg));
await pg.click('#histList li:nth-child(1) .hist-open'); await pause(pg, 200);
check('and with the reply pasted at the time', (await pg.inputValue('#ctx')) === 'their old reply' && (await T(pg, '#inTitle')) === 'Follow-up');
await pg.click('#histList li:nth-child(2) .hist-pin'); await pause(pg, 100);
r = await rows(pg);
check('pinning moves a prompt to the top', r[0].includes('An old prompt') && r[0].includes('Pinned'), r);
await pg.fill('#histSearch', 'follow');
check('search narrows the list', (await rows(pg)).length === 1);
await pg.fill('#histSearch', '');
await pg.click('#histList li:nth-child(1) .hist-del');
check('delete asks first', (await T(pg, '#histList li:nth-child(1) .hist-del')) === 'Confirm delete' && (await rows(pg)).length === 2);
await pg.click('#histList li:nth-child(1) .hist-del'); await pause(pg, 150);
check('then deletes everywhere', (await rows(pg)).length === 1 && !Object.keys(await db(pg)).some((k) => k.endsWith('/a')));
await pg.click('#histList li:nth-child(1) .hist-del'); await pg.click('#histList li:nth-child(1) .hist-del'); await pause(pg, 150);
await pg.reload(); await pause(pg, 300);
check('a deleted prompt does not come back after a reload', (await rows(pg)).length === 0, await rows(pg));
await pg.context().close();

pg = await open({}, { seed: { 'opg.last': { ask: 'Before history', ctx: '', mode: 'new', raw: '<prompt>\nB\n</prompt>' } } });
check('a prompt from before history existed is still carried over', (await rows(pg))[0]?.includes('Before history'), await rows(pg));
await pg.context().close();

pg = await open({ slow: 700, settle: 50 });
await write(pg, 'Written while connecting', { text: reply('QUICK') }); await write(pg, 'And another', { text: reply('QUICK 2') }); await pause(pg, 1700);
check('prompts written before history connects are not lost', (await rows(pg)).length === 2 && Object.keys(await db(pg)).filter((k) => k.includes('/history/')).length === 2, await rows(pg));
await pg.context().close();

pg = await open({ full: true });
await write(pg, 'x'); await pause(pg, 100);
check('a full history says so and keeps the prompt on screen', (await T(pg, '#histNote')).includes('full') && (await sheet(pg)) === 'P1');
await pg.context().close();

pg = await open({ connect: 500, settle: 20 });
await write(pg, 'Early', { text: reply('REAL') }); await pause(pg, 800);
check('writing before Claude connects waits for it', (await sheet(pg)) === 'REAL');
await pg.context().close();

pg = await open({ claude: false });
await write(pg, 'Plan a trip');
check('outside Claude: a basic prompt, no try or update buttons, and it says why', (await sheet(pg)).startsWith('Plan a trip.') && await pg.isHidden('#tryBtn') && await pg.isHidden('#tweakForm') && await pg.isVisible('#connMsg'));
await pg.reload(); await pause(pg, 200);
check('outside Claude: history is kept in this browser', (await rows(pg)).length === 1 && (await T(pg, '#histWhere')).includes('this browser'));
await pg.context().close();

// ---------- Drafts, other scripts, safety ----------
pg = await open();
await pg.fill('#ask', 'half a thought'); await pause(pg, 400); await pg.reload(); await pause(pg, 200);
check('unsent typing survives a reload', (await pg.inputValue('#ask')) === 'half a thought');
await write(pg, 'اكتب رسالة', { text: reply('<details>\nالاسم: {{اسم_المالك}}\n</details>\nاكتب رسالة.') });
check('blanks work in other alphabets', (await pg.$$('.blank[contenteditable]')).length === 1);
await write(pg, '<img src=x onerror="window.__xss=1">Hi', { text: reply('<img src=x onerror="window.__xss=1"> {{A}}', { q: '- <img src=x onerror="window.__xss=1">? | <b>a</b> | c' }) });
check('typed or generated markup is only ever shown as text', !(await pg.evaluate(() => window.__xss)) && (await rows(pg))[0].includes('<img') && (await sheet(pg)).includes('<img'));
await pg.click('#newBtn');
check('New prompt clears everything', (await pg.inputValue('#ask')) === '' && (await sheet(pg)).includes('appears here') && await pg.isHidden('#answerPane'));
await pg.reload(); await pause(pg, 200);
check('and stays clear after a reload', (await sheet(pg)).includes('appears here'));
await pg.click('.idea >> nth=0'); await pg.fill('#ask', 'Mine'); await pg.click('.idea >> nth=1');
check('suggestions add to typed text instead of replacing it', (await pg.inputValue('#ask')).startsWith('Mine\n\nLook through'));
await pg.context().close();

// ---------- Phone and dark ----------
for (const [width, dark] of [[390, false], [390, true], [820, false], [1440, true]]) {
  pg = await open({}, { width, dark });
  await write(pg, 'You are a guide. Plan a day in Rome for two people who love food', { text: reply('<details>\nDates: {{TRAVEL_DATES}}\n</details>\n\nYou are a guide in Rome. Plan one day for two people who love food.', { q: '- What budget? | Low | Medium | No limit' }) });
  await pg.click('.blank'); await pg.keyboard.type('3 to 4 May');
  await queue(pg, { text: '## Morning\n\nCoffee at the bar, standing up.\n\n| Time | Place | What to order there |\n|---|---|---|\n| 9:00 | Testaccio market | Supplì and a very long description of a sandwich |' });
  await pg.click('#tryBtn'); await pause(pg, 500);
  const w = await pg.evaluate(() => document.documentElement.scrollWidth);
  check(`no sideways scroll at ${width}px${dark ? ', dark' : ''}`, w <= width, String(w));
  const small = await pg.evaluate(() => matchMedia('(pointer: coarse)').matches ? [...document.querySelectorAll('.btn')].filter((x) => x.offsetParent && x.getBoundingClientRect().height < 43).map((x) => x.id || x.textContent) : []);
  check(`touch targets are big enough at ${width}px${dark ? ', dark' : ''}`, !small.length, small);
  if (shots) await pg.screenshot({ path: `${shots}/full-${width}${dark ? '-dark' : ''}.png`, fullPage: true });
  await pg.context().close();
}

console.log(out.join('\n'));
const bad = out.filter((x) => x.startsWith('FAIL')).length;
console.log(`\n${out.length - bad} passed, ${bad} failed. Page errors: ${errs.length ? errs.join(' | ') : 'none'}`);
await b.close();
process.exit(bad || errs.length ? 1 : 0);
