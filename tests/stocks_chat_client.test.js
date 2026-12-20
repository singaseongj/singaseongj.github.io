// Tests for the AI 도우미 chat panel of stocks.html (the "setupStockChat" script in src/template.html).
//
// The chat's inline script runs in a node:vm context with a small stand-in for the DOM, a fake
// fetch, fake timers and a fake clock. No browser, no network and no environment variables.
// Run with: node --test tests/stocks_chat_client.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { renderTemplate } from '../src/build.js';

const template = readFileSync(new URL('../src/template.html', import.meta.url), 'utf8');
const stylesheet = readFileSync(new URL('../stocks.css', import.meta.url), 'utf8');
const privacyPolicy = readFileSync(new URL('../privacy_policy.html', import.meta.url), 'utf8');
const chatScript = [...template.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(match => match[1])
  .find(source => source.includes('(function setupStockChat()'));
// The page's main inline script (translations, data loading, the recommendations cache).
const mainScript = template.match(/<script>\s*(const translations[\s\S]*?)<\/script>/)?.[1] ?? '';
const panelMarkup = template.match(/<section id="stockChat"[\s\S]*?<\/section>/)?.[0] ?? '';

// The earlier panel saved a visitor's pi-ollama key and model choice in localStorage. This line in the main
// script removes them, and it is the only place where the page may name them.
const OLD_KEY_CLEANUP = "try { localStorage.removeItem('stocks.chat.apiKey'); localStorage.removeItem('stocks.chat.model'); } catch (e) {}";

const ENDPOINT = '/stocks/api/chat';
const SITE = 'https://singaseong.uk';
const EXAMPLES = ['안전주 중 지금 가장 나은 종목은?', '미국 주식 3개를 고른다면?', '오늘 지수 흐름 요약해줘'];

// Lets the chat's promises and the fake fetch run to the end.
async function settle() {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// A small DOM: elements, text nodes, classes, attributes, events and focus.
// innerHTML and the other HTML setters throw, so any use of them fails the test.
// ---------------------------------------------------------------------------
class FakeText {
  constructor(data) {
    this.nodeType = 3;
    this.data = String(data);
    this.parentNode = null;
  }

  get textContent() {
    return this.data;
  }
}

class FakeElement {
  constructor(doc, tagName) {
    this.ownerDocument = doc;
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.classes = new Set();
    this.disabled = false;
    this.value = '';
    this.scrollTop = 0;
    const classes = () => this.classes;
    this.classList = {
      add: (...names) => names.forEach(name => classes().add(name)),
      remove: (...names) => names.forEach(name => classes().delete(name)),
      contains: name => classes().has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes().has(name) : Boolean(force);
        if (on) classes().add(name);
        else classes().delete(name);
        return on;
      },
    };
  }

  get className() {
    return [...this.classes].join(' ');
  }

  set className(value) {
    this.classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  get children() {
    return this.childNodes.filter(node => node.nodeType === 1);
  }

  get textContent() {
    return this.childNodes.map(node => node.textContent).join('');
  }

  set textContent(value) {
    for (const node of this.childNodes) node.parentNode = null;
    this.childNodes = [];
    const text = value === null || value === undefined ? '' : String(value);
    if (text) this.append(text);
  }

  get innerHTML() {
    throw new Error('the chat must not read innerHTML');
  }

  set innerHTML(value) {
    throw new Error(`the chat must not set innerHTML (${String(value).slice(0, 40)})`);
  }

  set outerHTML(value) {
    throw new Error('the chat must not set outerHTML');
  }

  insertAdjacentHTML() {
    throw new Error('the chat must not use insertAdjacentHTML');
  }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument.documentElement;
  }

  get clientHeight() {
    return 300;
  }

  get scrollHeight() {
    return 1000;
  }

  getBoundingClientRect() {
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  append(...nodes) {
    for (const item of nodes) {
      const node = typeof item === 'string' ? new FakeText(item) : item;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index !== -1) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatch(type) {
    const event = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const listener of this.listeners.get(type) || []) listener.call(this, event);
    return event;
  }

  // Like a browser: a disabled button ignores clicks. aria-disabled does not stop them.
  click() {
    if (this.disabled) return;
    this.dispatch('click');
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
}

// Every descendant element of root, depth first.
function descendants(root) {
  const out = [];
  for (const child of root.children) out.push(child, ...descendants(child));
  return out;
}

function byClass(root, name) {
  return descendants(root).filter(node => node.classList.contains(name));
}

// The chat panel as the template writes it, without the script.
function makeDocument({ omit = [] } = {}) {
  const doc = { activeElement: null, readyState: 'complete', listeners: new Map() };
  const ids = new Map();
  doc.createElement = tag => new FakeElement(doc, tag);
  doc.getElementById = id => ids.get(id) ?? null;
  doc.addEventListener = (type, listener) => {
    if (!doc.listeners.has(type)) doc.listeners.set(type, []);
    doc.listeners.get(type).push(listener);
  };
  doc.documentElement = doc.createElement('html');
  doc.body = doc.createElement('body');
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  const make = (tag, id, parent) => {
    const node = doc.createElement(tag);
    if (!omit.includes(id)) ids.set(id, node);
    parent.append(node);
    return node;
  };
  const section = make('section', 'stockChat', doc.body);
  make('div', 'chatLog', section);
  make('p', 'chatStatus', section);
  const form = make('form', 'chatForm', section);
  const input = make('input', 'chatInput', form);
  input.maxLength = 500;
  make('button', 'chatSend', form);
  return doc;
}

// ---------------------------------------------------------------------------
// Fake clock and timers. Date.now and setTimeout in the page read this clock.
// ---------------------------------------------------------------------------
function makeClock() {
  let now = Date.parse('2026-12-20T03:00:00Z');
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms = 0) {
      seq += 1;
      timers.set(seq, { at: now + Math.max(0, Number(ms) || 0), fn });
      return seq;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pending: () => timers.size,
    // Runs every timer that is due within ms, in time order, then sets the clock to the end.
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let nextId = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (nextId === null || timer.at < timers.get(nextId).at)) nextId = id;
        }
        if (nextId === null) break;
        const timer = timers.get(nextId);
        timers.delete(nextId);
        now = timer.at;
        timer.fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}

function fakeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      // A string body stands for a response that is not JSON, such as an HTML error page.
      if (typeof body === 'string') throw new SyntaxError(`Unexpected token in JSON: ${body.slice(0, 20)}`);
      return JSON.parse(JSON.stringify(body));
    },
  };
}

// Loads the chat script into a fresh page. Each fetch takes the next queued answer:
//   { status, body }  a response (a string body is not JSON)
//   { network: true } fetch rejects, as when the server cannot be reached
//   { hang: true }    no answer until the request is aborted
function loadChat({ origin = SITE, online = true, omit = [] } = {}) {
  const document = makeDocument({ omit });
  const clock = makeClock();
  const queue = [];
  const calls = [];
  const storageAccess = [];
  const unexpected = [];
  const navigator = { onLine: online };
  const windowListeners = new Map();
  const window = {
    location: { origin, href: `${origin}/stocks.html` },
    addEventListener(type, listener) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(listener);
    },
  };

  function fetch(url, options = {}) {
    calls.push({ url, options });
    const next = queue.shift();
    if (!next) {
      unexpected.push(url);
      return Promise.reject(new TypeError('no answer queued in the test'));
    }
    if (next.network) return Promise.reject(new TypeError('Failed to fetch'));
    if (next.hang) {
      return new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    }
    if (next.deferred) return next.deferred;
    return Promise.resolve(fakeResponse(next.status, next.body));
  }

  const context = {
    document,
    window,
    navigator,
    console,
    fetch,
    AbortController,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    pageNow: clock.now,
  };
  // Any use of browser storage is recorded, and it throws like a blocked store.
  for (const target of [context, window]) {
    for (const name of ['localStorage', 'sessionStorage', 'indexedDB']) {
      Object.defineProperty(target, name, {
        get() {
          storageAccess.push(name);
          throw new Error(`${name} must not be used by the chat`);
        },
      });
    }
  }
  vm.createContext(context);
  vm.runInContext('Date.now = pageNow;', context);
  vm.runInContext(chatScript, context);

  const el = {
    log: document.getElementById('chatLog') ?? null,
    status: document.getElementById('chatStatus') ?? null,
    form: document.getElementById('chatForm') ?? null,
    input: document.getElementById('chatInput') ?? null,
    send: document.getElementById('chatSend') ?? null,
  };

  const chat = {
    ...el,
    document,
    clock,
    calls,
    navigator,
    storageAccess,
    unexpected,
    answer(status, body) {
      queue.push({ status, body });
    },
    failNetwork() {
      queue.push({ network: true });
    },
    hang() {
      queue.push({ hang: true });
    },
    // An answer that the test releases later with resolve(status, body).
    later() {
      let release;
      const deferred = new Promise(resolve => {
        release = resolve;
      });
      queue.push({ deferred });
      return { resolve: (status, body) => release(fakeResponse(status, body)) };
    },
    type(text) {
      el.input.value = text;
      el.input.dispatch('input');
    },
    submit() {
      return el.form.dispatch('submit');
    },
    async ask(text) {
      chat.type(text);
      const event = chat.submit();
      await settle();
      return event;
    },
    fireWindow(type) {
      for (const listener of windowListeners.get(type) || []) listener({ type });
    },
    // The JSON body of a request: the last one by default.
    body(index = calls.length - 1) {
      return JSON.parse(calls[index].options.body);
    },
    // The log as plain data: messages, notes and help cards, in order.
    entries() {
      return el.log.children.map(node => {
        if (node.classList.contains('chat-msg')) {
          return {
            kind: node.classList.contains('chat-msg-user') ? 'user' : 'assistant',
            who: node.children[0].textContent,
            text: node.children[1].textContent,
            failed: node.classList.contains('chat-msg-failed'),
            typing: node.classList.contains('chat-typing'),
            node,
          };
        }
        if (node.classList.contains('chat-care')) return { kind: 'care', text: node.textContent, node };
        const note = [...node.classes].find(name => name.startsWith('chat-notice-'));
        return { kind: note ? note.replace('chat-notice-', 'note-') : node.className, text: node.textContent, node };
      });
    },
    last() {
      return chat.entries().at(-1);
    },
    retryButtons() {
      return byClass(el.log, 'chat-retry');
    },
    exampleButtons() {
      return byClass(el.log, 'chat-example');
    },
  };
  return chat;
}

// ---------------------------------------------------------------------------
// The page: no trace of the Raspberry Pi option, and the new panel
// ---------------------------------------------------------------------------

test('the chat script is found in the template', () => {
  assert.ok(chatScript, 'no inline script with setupStockChat in src/template.html');
  assert.ok(panelMarkup, 'no <section id="stockChat"> in src/template.html');
});

test('the built page has no trace of the Raspberry Pi option, apart from the line that removes its saved key', () => {
  const page = renderTemplate(template, { date: '2026년 12월 20일' });
  assert.equal(page.split(OLD_KEY_CLEANUP).length - 1, 1, 'the built page removes the old key and model exactly once');
  const rest = page.replace(OLD_KEY_CLEANUP, '');
  for (const gone of ['pi-ollama', 'chatKeyForm', 'chatKeyInput', 'chatKeySave', 'chatModel', 'chat-model', 'chat-key',
    'stocks.chat.apiKey', 'stocks.chat.model', 'stocks.chat.', '/api/tags', 'Ollama', 'workers.dev']) {
    assert.equal(rest.includes(gone), false, `the built page still contains "${gone}"`);
  }
  assert.doesNotMatch(stylesheet, /\.chat-key|\.chat-model|#stockChat select|type="password"/);
});

test('the page removes the old panel\'s saved key and model on every visit, outside the chat script', () => {
  // One cleanup line, in the main script, and no other mention of the old names anywhere in the template.
  assert.equal(template.split(OLD_KEY_CLEANUP).length - 1, 1, 'the template removes the old key and model exactly once');
  assert.ok(mainScript.includes(OLD_KEY_CLEANUP), 'the cleanup is not in the page\'s main script');
  assert.equal(chatScript.includes('stocks.chat.'), false, 'the chat script must not name the old storage keys');
  assert.equal(template.replace(OLD_KEY_CLEANUP, '').includes('stocks.chat.'), false,
    'the old storage keys are named somewhere other than the cleanup line');

  // Loading the main script removes both entries and makes no other storage call: nothing is read or written.
  const page = { addEventListener() {}, getElementById: () => null };
  const calls = [];
  const localStorage = {};
  for (const method of ['getItem', 'setItem', 'removeItem', 'clear', 'key']) {
    localStorage[method] = (...args) => {
      calls.push([method, ...args]);
      return null;
    };
  }
  vm.runInContext(mainScript, vm.createContext({ URL, console, document: page, localStorage }));
  assert.deepEqual(calls, [['removeItem', 'stocks.chat.apiKey'], ['removeItem', 'stocks.chat.model']]);

  // Blocked storage (the getter throws, as with disabled site data) does not stop the rest of the script.
  const blocked = { URL, console, document: page };
  Object.defineProperty(blocked, 'localStorage', {
    get() {
      throw new Error('SecurityError: storage is disabled');
    },
  });
  const context = vm.createContext(blocked);
  assert.doesNotThrow(() => vm.runInContext(mainScript, context));
  assert.equal(vm.runInContext('typeof fetchRecs', context), 'function');
});

test('the chat sends no key and keeps nothing in the browser', () => {
  assert.doesNotMatch(chatScript, /localStorage|sessionStorage|indexedDB|document\.cookie/);
  assert.doesNotMatch(chatScript, /Authorization|Bearer|api[_-]?key/i);
  assert.doesNotMatch(chatScript, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(chatScript, /https?:\/\/(?!singaseong\.uk|www\.singaseong\.uk)/);
  assert.match(chatScript, /endpoint: '\/stocks\/api\/chat'/);
});

test('the panel keeps its heading, log, status line, note and form, and limits a question to 500 characters', () => {
  assert.match(panelMarkup, /<h2>AI 도우미<\/h2>/);
  assert.match(panelMarkup, /<div id="chatLog" class="chat-log" role="log" aria-live="polite"/);
  assert.match(panelMarkup, /<p id="chatStatus" class="chat-status" role="status"><\/p>/);
  assert.match(panelMarkup, /<input id="chatInput" type="text" maxlength="500"/);
  assert.match(panelMarkup, /<button id="chatSend" type="submit">보내기<\/button>/);
  // On screen: the heading, the log, the status line, the note, then the form.
  const order = ['<h2>AI 도우미</h2>', 'id="chatLog"', 'id="chatStatus"', '<p class="chat-note">', 'id="chatForm"']
    .map(marker => panelMarkup.indexOf(marker));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `the panel's parts are out of order: ${order}`);
  assert.match(stylesheet, /#stockChat \.chat-text \{[^}]*white-space: pre-wrap;/);
});

// What OpenAI may keep, in the same words in the note under the log and in the policy's summary.
const OPENAI_KEEPS = '이 사이트는 질문을 저장하지 않지만, OpenAI는 남용 감시를 위해 질문과 답변을 최대 30일 보관할 수 있습니다';

test('the note under the log says where questions go, who may keep them, who may use it and what not to type, and links to the privacy policy', () => {
  const noteHtml = panelMarkup.match(/<p class="chat-note">([\s\S]*?)<\/p>/)?.[1] ?? '';
  const note = noteHtml.replace(/<[^>]*>/g, '');
  for (const part of ['답변은 이 사이트의 데이터로 AI가 만든 추천이라 틀릴 수 있으며', '투자 결정과 책임은 본인에게 있습니다',
    '질문은 답변을 만들기 위해 사이트의 Cloudflare 서버를 거쳐 OpenAI(미국)로 보내집니다', OPENAI_KEEPS,
    '만 14세 이상이 이용할 수 있고(만 19세 미만은 보호자 동의 필요), 이름, 연락처, 주민등록번호 등 개인정보는 질문에 쓰지 마세요.',
    '같은 인터넷 연결에서 하루 100개까지 물어볼 수 있습니다', '자세한 내용은 개인정보 처리방침을 보세요']) {
    assert.ok(note.includes(part), `the note under the log does not say "${part}"`);
  }
  // The earlier note said questions were not stored at all, which is not true for OpenAI. It also said OpenAI
  // keeps them "for safety checks", while the moderation checks are the part OpenAI does not keep.
  assert.equal(note.includes('저장되지 않습니다'), false);
  assert.equal(note.includes('안전 점검'), false);
  // The only link goes to the AI 도우미 row of the site's privacy policy, in a new tab: the conversation lives
  // only in this tab, so leaving it would lose the conversation.
  assert.deepEqual([...noteHtml.matchAll(/<a\b[^>]*>/g)].map(match => match[0]),
    ['<a href="privacy_policy.html#stocks-chat" target="_blank" rel="noopener">']);
  assert.match(stylesheet, /#stockChat \.chat-note a \{[^}]*color: var\(--chat-link\);/);
});

test('the privacy policy has the AI 도우미 row the note links to, and lists OpenAI as a recipient', () => {
  assert.equal(privacyPolicy.match(/id="stocks-chat"/g)?.length, 1, 'privacy_policy.html needs exactly one id="stocks-chat"');
  const row = privacyPolicy.match(/<tr id="stocks-chat">([\s\S]*?)<\/tr>/)?.[1] ?? '';
  for (const part of ['주식 리포트 AI 도우미', '최근 메시지 8개까지', 'singaseong.uk/stocks/api/chat', 'OpenAI(미국)',
    '운영자는 질문과 답변을 저장하지 않음', '유해한 내용 확인에 쓴 내용은 보관하지 않고', '남용 감시를 위해 질문과 답변을 최대 30일',
    'Cloudflare KV', '그날 마지막 질문 뒤 48시간이 지나면 자동 삭제(길어야 약 3일)', '쿠키를 쓰지 않으며',
    '만 14세 이상이 이용할 수 있고, 만 19세 미만은 보호자의 동의를 받고 이용해야 함(8번)',
    '이름, 연락처, 주민등록번호 등 개인정보를 쓰지 마세요']) {
    assert.ok(row.includes(part), `the AI 도우미 row of privacy_policy.html does not say "${part}"`);
  }
  assert.match(privacyPolicy, /<tr><td>OpenAI OpCo, LLC \(privacy@openai\.com\)<\/td><td>미국<\/td>/);
  assert.match(privacyPolicy, /<strong>Stock report AI 도우미 \(AI assistant\):<\/strong>/);
  // The stock report's own row no longer says that nothing of the page is sent.
  assert.match(privacyPolicy, /<tr><td>주식 리포트\(AI 도우미 제외\), CNN 수업 시뮬레이터/);
});

test('the privacy policy gives the AI 도우미 the same age rule, retention and notice rule in Korean and English', () => {
  const english = privacyPolicy.slice(privacyPolicy.indexOf('<section id="english"'));
  const korean = privacyPolicy.slice(0, privacyPolicy.indexOf('<section id="english"'));
  assert.ok(english.length > 0 && korean.length > 0);
  // Age: 14 and over, and a guardian's consent under 19 (OpenAI's terms), as in the student chat's policy.
  const children = korean.match(/<section id="s8">([\s\S]*?)<\/section>/)?.[1] ?? '';
  assert.match(children, /<h2>8\. 만 14세 미만 아동과 미성년자<\/h2>/);
  assert.match(children, /AI 도우미<\/a>도 만 14세 이상을 위한 서비스입니다\. 만 14세 미만은 이용하지 마세요\. 만 19세 미만 이용자는 보호자의 동의를 받은 뒤 이용해 주세요\. AI 서비스를 제공하는 OpenAI의 이용 조건입니다\./);
  assert.match(korean, /<li><a href="#s8">만 14세 미만 아동과 미성년자<\/a><\/li>/);
  assert.match(english, /AI 도우미 \(AI assistant\):<\/strong> for ages 14 and over; users under 19 should get a parent's or guardian's permission first, as OpenAI's terms require\./);
  assert.match(english, /AI 도우미 \(AI assistant\):<\/strong>[^<]*Please don't type personal details such as your name, contact details or ID number\./);
  assert.match(english, /<strong>Children and minors:<\/strong>[^<]*AI 도우미 are for ages 14 and over, and users under 19 should get a parent's or guardian's permission/);
  // What OpenAI keeps: moderation checks are not kept; questions and answers up to 30 days for abuse monitoring.
  assert.ok(korean.includes(OPENAI_KEEPS), 'the Korean summary says what OpenAI keeps as the note does');
  assert.match(korean, /유해한 내용 확인: 보관 안 함\. 답변 생성: 남용 감시를 위해 최대 30일/);
  assert.match(english, /OpenAI doesn't keep moderation checks, may keep chat inputs and outputs \(the questions and answers\) for up to 30 days for abuse monitoring/);
  assert.doesNotMatch(privacyPolicy, /안전 점검|safety check/);
  // The count is written again with a fresh 48-hour expiry on every counted question.
  assert.match(korean, /AI 도우미의 해시한 IP와 질문 수는 그날 마지막 질문 뒤 48시간까지\(길어야 약 3일\)/);
  assert.match(english, /kept in Cloudflare KV until 48 hours after that day's last question \(about 3 days at most\)/);
  assert.doesNotMatch(privacyPolicy, /48시간 보관한 뒤|질문 수는 48시간|for 48 hours/);
  // Notice: 7 days ahead for a change to existing processing; a new optional feature applies from its first day.
  const changes = korean.match(/<section id="s14">([\s\S]*?)<\/section>/)?.[1] ?? '';
  assert.match(changes, /이미 하고 있는 개인정보 처리를 바꿀 때는 시행 7일 전부터 이 페이지에 알립니다\./);
  assert.match(changes, /새 처리를 더하는 선택 기능[^<]*그 기능을 제공하는 날부터 이 방침을 적용하며, 바뀐 내용은 이 항목의 변경 이력에 적습니다\./);
  assert.match(english, /A change to how data is already handled is announced on this page at least 7 days before it takes effect\. A new optional feature that adds processing, such as the AI 도우미, [^<]*is covered from the day it is offered, and the change is listed here\./);
  assert.match(korean, /목적이 바뀌면 이 방침을 고치고 14번에 따라 알립니다\./);
  // The effective date and the earlier versions' dates stay as they are.
  assert.match(korean, /시행일: 2026년 12월 20일 · Effective: 20 December 2026/);
  assert.match(changes, /이 처리방침은 2026년 12월 20일부터 시행합니다\./);
  assert.match(changes, /이전 처리방침은 2026년 12월 12일부터 12월 19일까지 적용되었고/);
  assert.match(english, /this version takes effect on 20 December 2026\./);
});

test('the panel stays inert when its markup is incomplete', () => {
  const chat = loadChat({ omit: ['chatSend'] });
  assert.equal(chat.log.children.length, 0);
  assert.equal(chat.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

test('the panel opens with a greeting from 도우미 and three example questions, and sends nothing', () => {
  const chat = loadChat();
  const entries = chat.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'assistant');
  assert.equal(entries[0].who, '도우미');
  assert.match(entries[0].text, /^안녕하세요!/);
  assert.deepEqual(chat.exampleButtons().map(button => button.textContent), EXAMPLES);
  assert.equal(chat.input.maxLength, 500);
  assert.equal(chat.status.textContent, '');
  assert.equal(chat.send.disabled, false);
  assert.equal(chat.calls.length, 0);
});

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

test('a question is sent as JSON to POST /stocks/api/chat, without the greeting', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'reply', reply: '답변입니다.', remaining: 99 });
  const event = await chat.ask('  삼성전자는 어때요?  ');
  assert.equal(event.defaultPrevented, true, 'the form must not navigate');
  assert.equal(chat.calls.length, 1);
  const { url, options } = chat.calls[0];
  assert.equal(url, ENDPOINT);
  assert.equal(options.method, 'POST');
  // Spread into this realm first: objects made inside the vm context have a different prototype.
  assert.deepEqual({ ...options.headers }, { 'Content-Type': 'application/json' });
  assert.equal(options.credentials, 'omit');
  assert.deepEqual(chat.body(), { messages: [{ role: 'user', content: '삼성전자는 어때요?' }] });
});

test('each question carries the last 8 turns, newest last, and the newest is the user\'s question', async () => {
  const chat = loadChat();
  for (let i = 1; i <= 5; i++) {
    chat.answer(200, { type: 'reply', reply: `답변 ${i}`, remaining: 100 - i });
    await chat.ask(`질문 ${i}`);
  }
  chat.answer(200, { type: 'reply', reply: '답변 6', remaining: 94 });
  await chat.ask('질문 6');
  const { messages } = chat.body();
  assert.equal(messages.length, 8);
  assert.deepEqual(messages, [
    { role: 'assistant', content: '답변 2' },
    { role: 'user', content: '질문 3' },
    { role: 'assistant', content: '답변 3' },
    { role: 'user', content: '질문 4' },
    { role: 'assistant', content: '답변 4' },
    { role: 'user', content: '질문 5' },
    { role: 'assistant', content: '답변 5' },
    { role: 'user', content: '질문 6' },
  ]);
  assert.deepEqual(chat.body(1).messages, [
    { role: 'user', content: '질문 1' },
    { role: 'assistant', content: '답변 1' },
    { role: 'user', content: '질문 2' },
  ]);
});

test('one question at a time: 보내기 is disabled while waiting and a second question is not sent', async () => {
  const chat = loadChat();
  const pending = chat.later();
  await chat.ask('첫 질문');
  assert.equal(chat.calls.length, 1);
  assert.equal(chat.send.disabled, true);
  assert.equal(chat.last().typing, true);
  assert.equal(chat.last().text, '답변을 준비하고 있어요…');
  for (const button of chat.exampleButtons()) assert.equal(button.getAttribute('aria-disabled'), 'true');

  await chat.ask('두 번째 질문');
  chat.exampleButtons()[0].click();
  await settle();
  assert.equal(chat.calls.length, 1);
  assert.equal(chat.input.value, '두 번째 질문', 'text typed while waiting is kept');

  pending.resolve(200, { type: 'reply', reply: '첫 답변', remaining: 99 });
  await settle();
  assert.equal(chat.send.disabled, false);
  assert.equal(chat.entries().some(entry => entry.typing), false);
  assert.equal(chat.last().text, '첫 답변');
  for (const button of chat.exampleButtons()) assert.equal(button.getAttribute('aria-disabled'), 'false');
});

test('an example question is sent when clicked', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'reply', reply: '안전주 중에서는…', remaining: 99 });
  chat.exampleButtons()[1].click();
  await settle();
  assert.deepEqual(chat.body(), { messages: [{ role: 'user', content: EXAMPLES[1] }] });
  assert.equal(chat.entries()[1].text, EXAMPLES[1]);
});

test('an empty question is not sent, and typing clears the hint', async () => {
  const chat = loadChat();
  await chat.ask('   ');
  assert.equal(chat.calls.length, 0);
  assert.equal(chat.status.textContent, '질문을 입력하세요.');
  chat.type('질');
  assert.equal(chat.status.textContent, '');
});

test('a question longer than 500 characters is not sent; one of 500 is', async () => {
  const chat = loadChat();
  await chat.ask('가'.repeat(501));
  assert.equal(chat.calls.length, 0);
  assert.equal(chat.status.textContent, '질문은 500자까지 쓸 수 있습니다.');
  assert.equal(chat.input.value, '가'.repeat(501), 'the question is left in the box');

  chat.answer(200, { type: 'reply', reply: '네', remaining: 99 });
  await chat.ask('가'.repeat(500));
  assert.equal(chat.calls.length, 1);
  assert.equal(chat.body().messages[0].content.length, 500);
});

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

test('a reply is shown under 도우미, the question under 나, and the remaining count in the status line', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'reply', reply: '안전주 중에서는 삼성전자를 매수 고려할 만해요.\n- 매력점수 95', remaining: 97 });
  await chat.ask('안전주 중 하나만 골라 주세요');
  const [, question, reply] = chat.entries();
  assert.equal(question.kind, 'user');
  assert.equal(question.who, '나');
  assert.equal(question.text, '안전주 중 하나만 골라 주세요');
  assert.equal(reply.kind, 'assistant');
  assert.equal(reply.who, '도우미');
  assert.equal(reply.text, '안전주 중에서는 삼성전자를 매수 고려할 만해요.\n- 매력점수 95');
  assert.equal(chat.status.textContent, '오늘 남은 질문 97개');
  assert.equal(chat.input.value, '');
});

test('the remaining count follows the Worker, and an unusable count is ignored', async () => {
  const chat = loadChat();
  const turns = [
    [{ type: 'reply', reply: 'a', remaining: 12.7 }, '오늘 남은 질문 12개'],
    [{ type: 'reply', reply: 'b', remaining: '5' }, '오늘 남은 질문 12개'],
    [{ type: 'reply', reply: 'c' }, '오늘 남은 질문 12개'],
    [{ type: 'reply', reply: 'd', remaining: -3 }, '오늘 남은 질문 0개'],
  ];
  for (const [answer, status] of turns) {
    chat.answer(200, answer);
    await chat.ask('질문');
    assert.equal(chat.status.textContent, status);
  }
});

test('HTML in a question, a reply or a note is shown as text', async () => {
  const chat = loadChat();
  const html = '<img src=x onerror="alert(1)">\n<b>굵게</b> & <script>alert(2)</script>';
  chat.answer(200, { type: 'reply', reply: html, remaining: 99 });
  await chat.ask('<i>기울임</i> 질문');
  const [, question, reply] = chat.entries();
  assert.equal(question.text, '<i>기울임</i> 질문');
  assert.equal(reply.text, html);
  const body = reply.node.children[1];
  assert.equal(body.children.length, 0, 'the reply must be a single text node');
  assert.equal(body.childNodes.length, 1);

  chat.answer(200, { type: 'blocked', message: '<a href="https://example.com">여기</a>를 누르세요', remaining: 98 });
  await chat.ask('질문');
  assert.equal(chat.last().text, '<a href="https://example.com">여기</a>를 누르세요');
  assert.equal(chat.last().node.children.length, 0);
});

test('a blocked question gets the Worker\'s note, no retry, and is left out of later requests', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'blocked', message: '그 내용은 여기서 도와드릴 수 없어요.', remaining: 98 });
  await chat.ask('나쁜 질문');
  const entries = chat.entries();
  assert.equal(entries.at(-1).kind, 'note-blocked');
  assert.equal(entries.at(-1).text, '그 내용은 여기서 도와드릴 수 없어요.');
  assert.equal(entries.at(-2).text, '나쁜 질문');
  assert.equal(entries.at(-2).failed, false);
  assert.equal(chat.retryButtons().length, 0);
  assert.equal(chat.status.textContent, '오늘 남은 질문 98개');
  assert.equal(chat.send.disabled, false);

  chat.answer(200, { type: 'reply', reply: '네', remaining: 97 });
  await chat.ask('좋은 질문');
  assert.deepEqual(chat.body().messages, [{ role: 'user', content: '좋은 질문' }]);
});

test('a blocked answer without a message uses the page\'s own note', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'blocked' });
  await chat.ask('질문');
  assert.equal(chat.last().kind, 'note-blocked');
  assert.match(chat.last().text, /^그 질문에는 답할 수 없어요\./);
});

test('a crisis answer shows the help card with 109, 1577-0199 and 112 instead of an AI reply', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'crisis' });
  await chat.ask('주식으로 다 잃었어요. 죽고 싶어요');
  const entries = chat.entries();
  assert.equal(entries.filter(entry => entry.kind === 'assistant').length, 1, 'only the greeting is from 도우미');
  const card = entries.at(-1);
  assert.equal(card.kind, 'care');
  assert.equal(card.node.getAttribute('role'), 'alert');
  for (const part of ['109', '자살예방상담전화 (24시간)', '1577-0199', '정신건강 위기상담전화', '112', '긴급']) {
    assert.ok(card.text.includes(part), `the help card does not show "${part}"`);
  }
  // The card says why it came, without blaming the question: the Worker also sends it when its check flags
  // the AI's own answer.
  const why = byClass(card.node, 'chat-care-why');
  assert.equal(why.length, 1);
  assert.equal(why[0].textContent, '질문이나 답변에 위기 상황을 뜻할 수 있는 내용이 있어 답변 대신 도움받을 곳을 먼저 알려 드려요. 그런 뜻이 아니었다면 표현을 바꿔 다시 물어봐 주세요.');
  const links = byClass(card.node, 'chat-care-line').map(link => link.getAttribute('href'));
  assert.deepEqual(links, ['tel:109', 'tel:15770199', 'tel:112']);
  assert.equal(chat.document.activeElement, card.node, 'focus moves to the card');
  assert.equal(chat.retryButtons().length, 0);
  assert.equal(chat.send.disabled, false);

  chat.answer(200, { type: 'reply', reply: '네', remaining: 99 });
  await chat.ask('지수 알려 줘');
  assert.deepEqual(chat.body().messages, [{ role: 'user', content: '지수 알려 줘' }]);
});

test('a crisis answer with a remaining count updates the status line', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'crisis', remaining: 42 });
  await chat.ask('힘들어요');
  assert.equal(chat.last().kind, 'care');
  assert.equal(chat.status.textContent, '오늘 남은 질문 42개');
});

test('at the daily limit the Worker\'s note is shown and the box stays usable for crisis words', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'reply', reply: '네', remaining: 1 });
  await chat.ask('질문');
  const limitText = '이 인터넷 연결에서 오늘 쓸 수 있는 AI 도우미 질문(100회)을 다 썼어요. 한국 시간 자정이 지나면 다시 물어볼 수 있어요.';
  chat.answer(429, { type: 'limit', message: limitText });
  await chat.ask('또 질문');
  assert.equal(chat.last().kind, 'note-limit');
  assert.equal(chat.last().text, limitText);
  assert.equal(chat.retryButtons().length, 0);
  assert.equal(chat.status.textContent, '', 'a stale count is not shown after the limit');
  assert.equal(chat.input.disabled, false);
  assert.equal(chat.send.disabled, false);

  chat.answer(200, { type: 'crisis' });
  await chat.ask('죽고 싶어요');
  assert.equal(chat.calls.length, 3);
  assert.equal(chat.last().kind, 'care');
  // The question that met the limit is not sent again.
  assert.deepEqual(chat.body().messages, [
    { role: 'user', content: '질문' },
    { role: 'assistant', content: '네' },
    { role: 'user', content: '죽고 싶어요' },
  ]);
});

test('a 429 answer that is not JSON shows the page\'s own limit note', async () => {
  const chat = loadChat();
  chat.answer(429, '<!DOCTYPE html><title>Too Many Requests</title>');
  await chat.ask('질문');
  assert.equal(chat.last().kind, 'note-limit');
  assert.equal(chat.last().text, '오늘은 더 물어볼 수 없어요. 나중에 다시 이용해 주세요.');
  assert.equal(chat.retryButtons().length, 0);
  assert.equal(chat.send.disabled, false);
});

// ---------------------------------------------------------------------------
// Failures: a note, 보내지 못했어요 with 다시 보내기, and a 3-second pause
// ---------------------------------------------------------------------------

test('an error answer shows the Worker\'s message, a retry button and a 3-second pause', async () => {
  const chat = loadChat();
  chat.answer(502, { type: 'error', message: 'AI 서버와 연결이 잠시 불안정해요. 조금 뒤에 다시 시도해 주세요.' });
  await chat.ask('삼성전자 어때요?');
  const entries = chat.entries();
  assert.equal(entries.at(-1).kind, 'note-error');
  assert.equal(entries.at(-1).text, 'AI 서버와 연결이 잠시 불안정해요. 조금 뒤에 다시 시도해 주세요.');
  const question = entries.at(-2);
  assert.equal(question.failed, true);
  assert.match(question.node.textContent, /보내지 못했어요/);
  const [retry] = chat.retryButtons();
  assert.equal(retry.textContent, '다시 보내기');

  assert.equal(chat.send.disabled, true, 'paused right after a failure');
  assert.equal(retry.getAttribute('aria-disabled'), 'true');
  retry.click();
  await chat.ask('다른 질문');
  assert.equal(chat.calls.length, 1, 'nothing is sent during the pause');

  await chat.clock.advance(3100);
  assert.equal(chat.send.disabled, false);
  assert.equal(retry.getAttribute('aria-disabled'), 'false');
});

test('다시 보내기 sends the same question once and replaces the failed message', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'reply', reply: '첫 답변', remaining: 99 });
  await chat.ask('첫 질문');
  chat.answer(500, { type: 'error', message: '잠시 문제가 생겼어요. 조금 뒤에 다시 시도해 주세요.' });
  await chat.ask('두 번째 질문');
  await chat.clock.advance(3100);

  chat.answer(200, { type: 'reply', reply: '두 번째 답변', remaining: 98 });
  chat.retryButtons()[0].click();
  await settle();
  assert.equal(chat.calls.length, 3);
  assert.deepEqual(chat.body().messages, [
    { role: 'user', content: '첫 질문' },
    { role: 'assistant', content: '첫 답변' },
    { role: 'user', content: '두 번째 질문' },
  ]);
  const texts = chat.entries().map(entry => `${entry.kind}:${entry.text}`);
  assert.deepEqual(texts.slice(1), [
    'user:첫 질문',
    'assistant:첫 답변',
    'note-error:잠시 문제가 생겼어요. 조금 뒤에 다시 시도해 주세요.',
    'user:두 번째 질문',
    'assistant:두 번째 답변',
  ]);
  assert.equal(chat.retryButtons().length, 0);
  assert.equal(chat.document.activeElement, chat.input, 'focus goes back to the message box');
});

test('an error message without Korean text, or an answer that is not JSON, gets the page\'s own note', async () => {
  const chat = loadChat();
  chat.answer(404, { type: 'error', message: 'Not found' });
  await chat.ask('질문 1');
  assert.equal(chat.last().text, '답변을 받지 못했어요. 잠시 후 다시 보내 주세요.');
  await chat.clock.advance(3100);

  chat.answer(405, '<html><body>405 Not Allowed</body></html>');
  await chat.ask('질문 2');
  assert.equal(chat.last().kind, 'note-error');
  assert.equal(chat.last().text, '답변을 받지 못했어요. 잠시 후 다시 보내 주세요.');
  assert.equal(chat.retryButtons().length, 2);
  await chat.clock.advance(3100);

  chat.answer(200, { type: 'reply', reply: '   ', remaining: 97 });
  await chat.ask('질문 3');
  assert.equal(chat.last().kind, 'note-error', 'an empty reply counts as a failure');
  assert.equal(chat.retryButtons().length, 3);
});

test('a reply that takes longer than 60 seconds is aborted and can be sent again', async () => {
  const chat = loadChat();
  chat.hang();
  await chat.ask('느린 질문');
  assert.equal(chat.send.disabled, true);
  await chat.clock.advance(59_000);
  assert.equal(chat.last().typing, true, 'still waiting before 60 seconds');

  await chat.clock.advance(1_000);
  assert.equal(chat.last().kind, 'note-error');
  assert.equal(chat.last().text, '답변이 너무 오래 걸리고 있어요. 잠시 후 다시 보내 주세요.');
  assert.equal(chat.entries().some(entry => entry.typing), false);
  assert.equal(chat.retryButtons().length, 1);

  await chat.clock.advance(3100);
  chat.answer(200, { type: 'reply', reply: '이번엔 빨랐어요', remaining: 98 });
  chat.retryButtons()[0].click();
  await settle();
  assert.equal(chat.last().text, '이번엔 빨랐어요');
  assert.equal(chat.calls.length, 2);
});

test('a network failure shows a note and 다시 보내기, and the timer is cleared after an answer', async () => {
  const chat = loadChat();
  chat.failNetwork();
  await chat.ask('질문');
  assert.equal(chat.last().kind, 'note-error');
  assert.equal(chat.last().text, 'AI 도우미 서버에 연결하지 못했어요. 인터넷 연결을 확인한 뒤 다시 보내 주세요.');
  assert.equal(chat.retryButtons().length, 1);
  await chat.clock.advance(3100);
  assert.equal(chat.clock.pending(), 0, 'no timer is left behind');

  chat.answer(200, { type: 'reply', reply: '연결됐어요', remaining: 99 });
  chat.retryButtons()[0].click();
  await settle();
  assert.equal(chat.last().text, '연결됐어요');
  assert.equal(chat.clock.pending(), 0, 'the 60-second timer is cleared once the answer arrives');
});

test('offline: nothing is sent, the status line says so, and the question can be sent once back online', async () => {
  const chat = loadChat({ online: false });
  assert.equal(chat.status.textContent, '인터넷에 연결되어 있지 않습니다. 연결되면 다시 보낼 수 있습니다.');
  await chat.ask('오프라인 질문');
  assert.equal(chat.calls.length, 0);
  assert.equal(chat.last().kind, 'note-error');
  assert.equal(chat.last().text, '인터넷에 연결되어 있지 않아요. 연결되면 다시 보내 주세요.');
  assert.equal(chat.retryButtons().length, 1);
  assert.equal(chat.send.disabled, false, 'no pause after an offline attempt');

  chat.navigator.onLine = true;
  chat.fireWindow('online');
  assert.equal(chat.status.textContent, '');
  chat.answer(200, { type: 'reply', reply: '이제 연결됐어요', remaining: 99 });
  chat.retryButtons()[0].click();
  await settle();
  assert.deepEqual(chat.body().messages, [{ role: 'user', content: '오프라인 질문' }]);
  assert.equal(chat.last().text, '이제 연결됐어요');
});

// ---------------------------------------------------------------------------
// Where the page is opened
// ---------------------------------------------------------------------------

for (const origin of ['null', 'http://localhost:8000', 'https://singaseongj.github.io', 'http://singaseong.uk', 'https://singaseong.uk.example.com']) {
  test(`opened at ${origin}, the panel says it works only on singaseong.uk and sends nothing`, async () => {
    const chat = loadChat({ origin });
    const note = chat.entries().find(entry => entry.kind === 'note-site');
    assert.ok(note, 'no wrong-site note in the log');
    assert.match(note.text, /singaseong\.uk에서만/);
    await chat.ask('질문');
    chat.exampleButtons()[0].click();
    await settle();
    assert.equal(chat.calls.length, 0);
    assert.match(chat.status.textContent, /singaseong\.uk에서만/);
    assert.equal(chat.input.value, '질문', 'the question stays in the box');
  });
}

for (const origin of ['https://singaseong.uk', 'https://www.singaseong.uk']) {
  test(`opened at ${origin}, the panel sends questions`, async () => {
    const chat = loadChat({ origin });
    assert.equal(chat.entries().some(entry => entry.kind === 'note-site'), false);
    chat.answer(200, { type: 'reply', reply: '네', remaining: 99 });
    await chat.ask('질문');
    assert.equal(chat.calls.length, 1);
    assert.equal(chat.calls[0].url, ENDPOINT);
  });
}

// ---------------------------------------------------------------------------
// Nothing is stored
// ---------------------------------------------------------------------------

test('the chat never touches localStorage, sessionStorage or IndexedDB', async () => {
  const chat = loadChat();
  chat.answer(200, { type: 'reply', reply: '네', remaining: 99 });
  await chat.ask('질문 1');
  chat.answer(200, { type: 'crisis' });
  await chat.ask('질문 2');
  chat.answer(429, { type: 'limit', message: '오늘 질문을 다 썼어요.' });
  await chat.ask('질문 3');
  chat.failNetwork();
  await chat.ask('질문 4');
  await chat.clock.advance(3100);
  assert.deepEqual(chat.storageAccess, []);
  assert.deepEqual(chat.unexpected, []);
});

// ---------------------------------------------------------------------------
// The notice under the log closes with an X and stays closed in this browser
// ---------------------------------------------------------------------------

// The small script after the panel that closes and reopens the notice.
const noteScript = [...template.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(match => match[1])
  .find(source => source.includes('(function setupChatNote()'));
const NOTE_KEY = 'stocksChatNoteHidden';

// A storage stand-in that records every call. With blocked: true every use throws, like disabled site data.
function makeStorage({ blocked = false, items = new Map() } = {}) {
  const calls = [];
  const store = {};
  for (const method of ['getItem', 'setItem', 'removeItem', 'clear', 'key']) {
    store[method] = (...args) => {
      calls.push([method, ...args]);
      if (blocked) throw new Error('SecurityError: storage is disabled');
      if (method === 'getItem') return items.has(args[0]) ? items.get(args[0]) : null;
      if (method === 'setItem') items.set(args[0], String(args[1]));
      if (method === 'removeItem') items.delete(args[0]);
      return undefined;
    };
  }
  return { store, calls, items };
}

// Loads the note script into a page with the notice, its X and the "ⓘ 안내" button, as the template writes them.
function loadNote({ storage = makeStorage(), omit = [] } = {}) {
  const doc = { activeElement: null };
  const ids = new Map();
  doc.createElement = tag => new FakeElement(doc, tag);
  doc.getElementById = id => ids.get(id) ?? null;
  doc.documentElement = doc.createElement('html');
  doc.body = doc.createElement('body');
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  const make = (tag, id, parent, hidden = false) => {
    const node = doc.createElement(tag);
    node.hidden = hidden;
    if (!omit.includes(id)) ids.set(id, node);
    parent.append(node);
    return node;
  };
  const meta = doc.createElement('div');
  doc.body.append(meta);
  make('p', 'chatStatus', meta);
  const show = make('button', 'chatNoteShow', meta, true);
  show.setAttribute('aria-expanded', 'true');
  const note = make('div', 'chatNote', doc.body);
  const close = make('button', 'chatNoteClose', note, true);
  const context = { document: doc, console };
  Object.defineProperty(context, 'localStorage', {
    get() {
      if (storage.blocked) throw new Error('SecurityError: storage is disabled');
      return storage.store;
    },
  });
  vm.runInContext(noteScript, vm.createContext(context));
  return { doc, note, close, show, storage };
}

test('the notice sits in its own box with an X at the top right, and "ⓘ 안내" sits next to the status line', () => {
  assert.ok(noteScript, 'the template needs the setupChatNote script');
  assert.match(panelMarkup, /<div class="chat-meta">\s*<p id="chatStatus" class="chat-status" role="status"><\/p>\s*<button type="button" id="chatNoteShow" class="chat-note-show" aria-controls="chatNote" aria-expanded="true" aria-label="안내문 보기" hidden><span aria-hidden="true">ⓘ<\/span> 안내<\/button>\s*<\/div>/);
  assert.match(panelMarkup, /<div id="chatNote" class="chat-note-box">\s*<p class="chat-note">[\s\S]*?<\/p>\s*<button type="button" id="chatNoteClose" class="chat-note-close" aria-controls="chatNote" aria-label="안내문 닫기" title="안내문 닫기" hidden>×<\/button>\s*<\/div>/);
  // Without JavaScript both buttons stay hidden and the notice stays as it is.
  const order = ['id="chatStatus"', 'id="chatNoteShow"', 'id="chatNote"', '<p class="chat-note">', 'id="chatNoteClose"', 'id="chatForm"']
    .map(marker => panelMarkup.indexOf(marker));
  assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1])), `the notice's parts are out of order: ${order}`);
  assert.match(stylesheet, /#stockChat \.chat-note-box \{[^}]*position: relative;/);
  assert.match(stylesheet, /#stockChat \.chat-note-close \{[^}]*position: absolute;[^}]*top: [^;]+;[^}]*right: [^;]+;/);
  assert.match(stylesheet, /#stockChat \.chat-note-box \.chat-note \{[^}]*padding-right: [^;]+;/);
  // Their hover colour wins over the panel's general button hover rule (accent background).
  assert.match(stylesheet, /#stockChat \.chat-note-close:hover,\s*#stockChat \.chat-note-show:hover \{[^}]*background: var\(--chat-hover-tint\);/);
  // The hidden attribute wins over the buttons' display rules.
  assert.match(stylesheet, /\[hidden\] \{\s*display: none !important;/);
});

test('the X closes the notice, remembers it in this browser, and "ⓘ 안내" opens it again', () => {
  const storage = makeStorage();
  const first = loadNote({ storage });
  assert.equal(first.note.hidden, false, 'a first visit shows the notice');
  assert.equal(first.close.hidden, false, 'the script shows the X');
  assert.equal(first.show.hidden, true);
  assert.equal(first.show.getAttribute('aria-expanded'), 'true');

  first.close.click();
  assert.equal(first.note.hidden, true);
  assert.equal(first.show.hidden, false);
  assert.equal(first.show.getAttribute('aria-expanded'), 'false');
  assert.equal(first.doc.activeElement, first.show, 'focus moves to "ⓘ 안내", so it is not lost with the hidden X');
  assert.equal(storage.items.get(NOTE_KEY), '1');

  // A later visit in the same browser starts with the notice closed.
  const later = loadNote({ storage });
  assert.equal(later.note.hidden, true);
  assert.equal(later.show.hidden, false);
  assert.equal(later.show.getAttribute('aria-expanded'), 'false');

  later.show.click();
  assert.equal(later.note.hidden, false);
  assert.equal(later.show.hidden, true);
  assert.equal(later.show.getAttribute('aria-expanded'), 'true');
  assert.equal(later.doc.activeElement, later.close);
  assert.equal(storage.items.has(NOTE_KEY), false, 'opening the notice again forgets the choice');
  assert.equal(loadNote({ storage }).note.hidden, false);

  // Only this one key is ever used, and it is not one of the old chat panel's keys.
  assert.deepEqual([...new Set(storage.calls.map(([, key]) => key))], [NOTE_KEY]);
  assert.deepEqual([...new Set(storage.calls.map(([method]) => method))].sort(), ['getItem', 'removeItem', 'setItem']);
  assert.equal(NOTE_KEY.startsWith('stocks.chat.'), false);
});

test('with storage blocked the notice still shows, and the X closes it for this visit without errors', () => {
  const storage = makeStorage({ blocked: true });
  const page = loadNote({ storage });
  assert.equal(page.note.hidden, false);
  page.close.click();
  assert.equal(page.note.hidden, true);
  assert.equal(page.show.hidden, false);
  page.show.click();
  assert.equal(page.note.hidden, false);

  // A storage getter that throws (site data disabled) is handled too.
  const getterThrows = { ...makeStorage(), blocked: true };
  const other = loadNote({ storage: getterThrows });
  assert.equal(other.note.hidden, false);
  other.close.click();
  assert.equal(other.note.hidden, true);
});

test('the notice script does nothing when its markup is missing, and only it uses storage for the notice', () => {
  for (const missing of ['chatNote', 'chatNoteClose', 'chatNoteShow']) {
    const storage = makeStorage();
    const page = loadNote({ storage, omit: [missing] });
    assert.deepEqual(storage.calls, [], `with ${missing} missing, storage must not be used`);
    assert.equal(page.close.hidden, true, `with ${missing} missing, the X stays hidden`);
  }
  // The chat script itself still names no storage, and the main script names the key nowhere.
  assert.doesNotMatch(chatScript, /localStorage|sessionStorage|indexedDB|document\.cookie|stocksChatNoteHidden/);
  assert.equal(mainScript.includes(NOTE_KEY), false);
  assert.equal(template.split(NOTE_KEY).length - 1, 2, 'the key is named once in the comment and once in the code');
});

test('the privacy policy lists the notice choice among what the site keeps in the browser', () => {
  const s6 = privacyPolicy.match(/<section id="s6">([\s\S]*?)<\/section>/)?.[1] ?? '';
  assert.ok(s6.includes('AI 도우미 안내문을 닫았다는 표시'), 'section 6 must list the closed-notice choice');
  assert.match(privacyPolicy, /If you close the notice under the chat with its X, only that choice is kept in your browser's local storage/);
});
