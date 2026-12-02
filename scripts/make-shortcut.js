#!/usr/bin/env node
'use strict';

// Makes the "MyStash" iOS Shortcut as a signed file, with your stash address and token already in it, so nobody
// has to build it in the Shortcuts editor. Run it on a Mac (signing needs macOS's `shortcuts` command):
//
//   node scripts/make-shortcut.js --url https://<your MyStash address>/api/intake [--token ms1_…] [--out file]
//
// It asks for the token if you don't pass it (so it stays out of your shell history). Then AirDrop the file to your
// iPhone and tap Add Shortcut. The file holds your token: send it only to your own phone, then delete it.
//
// The shortcut: shows up in the share sheet for links and text, asks "When?" (Today, This week, Someday, No rush),
// posts the share to MyStash as a form (text, priority) with your token, and shows MyStash's one-line answer as a
// notification ("Stashed." or what went wrong).

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const OBJ = '￼'; // where a variable sits inside Shortcuts' text fields

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const at = argv[i].indexOf('=');
    const flag = at < 0 ? argv[i] : argv[i].slice(0, at);
    const inline = at < 0 ? undefined : argv[i].slice(at + 1);
    const take = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === '--url') out.url = take();
    else if (flag === '--token') out.token = take();
    else if (flag === '--out') out.out = take();
    else if (flag === '--no-menu') out.noMenu = true;
    else if (flag === '--help' || flag === '-h') out.help = true;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  return out;
}

const uuid = () => crypto.randomUUID().toUpperCase();
const text = (value) => ({ Value: { string: value }, WFSerializationType: 'WFTextTokenString' });
const variable = (attachment) => ({ Value: { string: OBJ, attachmentsByRange: { '{0, 1}': attachment } }, WFSerializationType: 'WFTextTokenString' });
const shortcutInput = { Type: 'ExtensionInput' };
const output = (id, name) => ({ Type: 'ActionOutput', OutputUUID: id, OutputName: name });
const dictionary = (pairs) => ({
  Value: { WFDictionaryFieldValueItems: pairs.map(([key, value]) => ({ WFItemType: 0, WFKey: text(key), WFValue: value })) },
  WFSerializationType: 'WFDictionaryFieldValue',
});

// The workflow, as the Shortcuts app stores it.
function workflow({ url, token, menu = true }) {
  const chosen = uuid();
  const fetched = uuid();
  const message = uuid();
  const actions = [];
  const form = [['text', variable(shortcutInput)]];
  if (menu) {
    // This exact form (plain list items, the menu taking the list as its input) was imported and run on an iPhone on
    // 2026-12-02. Change it only with a new test on a phone.
    actions.push({ WFWorkflowActionIdentifier: 'is.workflow.actions.list', WFWorkflowActionParameters: { WFItems: ['Today', 'This week', 'Someday', 'No rush'] } });
    actions.push({ WFWorkflowActionIdentifier: 'is.workflow.actions.choosefromlist', WFWorkflowActionParameters: { UUID: chosen, WFChooseFromListActionPrompt: 'When?' } });
    form.push(['priority', variable(output(chosen, 'Chosen Item'))]);
  }
  actions.push({
    WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
    WFWorkflowActionParameters: {
      UUID: fetched,
      WFURL: url,
      WFHTTPMethod: 'POST',
      ShowHeaders: true,
      WFHTTPHeaders: dictionary([['Authorization', text(`Bearer ${token}`)]]),
      WFHTTPBodyType: 'Form',
      WFFormValues: dictionary(form),
    },
  });
  actions.push({
    WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
    WFWorkflowActionParameters: {
      UUID: message,
      WFGetDictionaryValueType: 'Value',
      WFDictionaryKey: 'message',
      WFInput: { Value: output(fetched, 'Contents of URL'), WFSerializationType: 'WFTextTokenAttachment' },
    },
  });
  actions.push({
    WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
    WFWorkflowActionParameters: { WFNotificationActionTitle: 'MyStash', WFNotificationActionBody: variable(output(message, 'Dictionary Value')), WFNotificationActionSound: false },
  });
  return {
    WFWorkflowClientVersion: '2302.0.4',
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: '900',
    WFWorkflowIcon: { WFWorkflowIconStartColor: 431817727, WFWorkflowIconGlyphNumber: 59446 },
    WFWorkflowTypes: ['ActionExtension'],
    // As tested on the phone: Safari's page, links, articles and text.
    WFWorkflowInputContentItemClasses: ['WFURLContentItem', 'WFSafariWebPageContentItem', 'WFArticleContentItem', 'WFStringContentItem'],
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowOutputContentItemClasses: [],
    WFWorkflowImportQuestions: [],
    WFWorkflowActions: actions,
  };
}

// A minimal XML property list writer (strings, numbers, booleans, arrays, dictionaries).
function plist(value) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const node = (v, pad) => {
    if (typeof v === 'string') return `${pad}<string>${esc(v)}</string>`;
    if (typeof v === 'boolean') return `${pad}<${v}/>`;
    if (typeof v === 'number') return `${pad}<integer>${v}</integer>`;
    if (Array.isArray(v)) return v.length ? `${pad}<array>\n${v.map((x) => node(x, `${pad}  `)).join('\n')}\n${pad}</array>` : `${pad}<array/>`;
    const keys = Object.keys(v);
    if (!keys.length) return `${pad}<dict/>`;
    return `${pad}<dict>\n${keys.map((k) => `${pad}  <key>${esc(k)}</key>\n${node(v[k], `${pad}  `)}`).join('\n')}\n${pad}</dict>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${node(value, '')}\n</plist>\n`;
}

// Asks without echoing the answer, so the token doesn't stay in the terminal's scrollback.
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let muted = false;
  rl._writeToOutput = (chunk) => { if (!muted) rl.output.write(chunk); };
  return new Promise((resolve) => {
    rl.question(question, (answer) => { rl.output.write('\n'); rl.close(); resolve(answer.trim()); });
    muted = true;
  });
}

async function main() {
  const opts = args(process.argv.slice(2));
  if (opts.help) {
    console.log('node scripts/make-shortcut.js --url https://<MyStash address>/api/intake [--token ms1_…] [--out MyStash.shortcut] [--no-menu]');
    return;
  }
  if (process.platform !== 'darwin') throw new Error('signing needs a Mac (the `shortcuts` command)');
  let url;
  try { url = new URL(opts.url || ''); } catch { throw new Error('--url must be the address MyStash shows under "Share from your iPhone"'); }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') throw new Error('--url must be https');
  if (!/\/api\/intake$/.test(url.pathname)) throw new Error('--url must end in /api/intake (copy it from MyStash)');
  const token = opts.token || await ask('Paste your stash token (ms1_…): ');
  if (!/^ms1_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('that is not a stash token: it starts with ms1_ (copy it from MyStash)');
  const out = path.resolve(opts.out || path.join(os.homedir(), 'Desktop', 'MyStash.shortcut'));
  if (!out.endsWith('.shortcut')) throw new Error('--out must name a .shortcut file');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mystash-shortcut-'));
  // The work folder holds the token: it goes whatever happens, Ctrl-C included.
  const cleanup = () => fs.rmSync(work, { recursive: true, force: true });
  process.once('SIGINT', () => { cleanup(); process.exit(130); });
  try {
    const unsigned = path.join(work, 'MyStash.shortcut');
    fs.writeFileSync(unsigned, plist(workflow({ url: url.href, token, menu: !opts.noMenu })), { mode: 0o600 });
    execFileSync('plutil', ['-lint', unsigned], { stdio: 'pipe' });
    execFileSync('plutil', ['-convert', 'binary1', unsigned], { stdio: 'pipe' });
    const signed = path.join(work, 'signed.shortcut');
    try {
      execFileSync('shortcuts', ['sign', '--mode', 'anyone', '--input', unsigned, '--output', signed], { stdio: 'pipe' });
    } catch (anyone) {
      try {
        execFileSync('shortcuts', ['sign', '--mode', 'people-who-know-me', '--input', unsigned, '--output', signed], { stdio: 'pipe' });
      } catch (known) {
        throw new Error(`signing failed (${String(anyone.stderr || anyone.message).trim()}; then ${String(known.stderr || known.message).trim()}). Is this Mac signed in to iCloud?`);
      }
    }
    fs.chmodSync(signed, 0o600);
    // Only now, with a signed file in hand, is anything at --out replaced.
    fs.copyFileSync(signed, out);
    fs.chmodSync(out, 0o600);
  } finally {
    cleanup();
  }
  console.log(`Made ${out}`);
  console.log('Next: AirDrop it to your iPhone (Finder: right-click > Share > AirDrop), open it, and tap Add Shortcut.');
  console.log('Then share any link from Safari: MyStash is in the share sheet (scroll the app row, or Edit Actions to pin it).');
  console.log('The file holds your token: delete it once the shortcut is added.');
}

if (require.main === module) {
  main().catch((error) => { console.error(`make-shortcut: ${error.message}`); process.exit(1); });
}

module.exports = { workflow, plist };
