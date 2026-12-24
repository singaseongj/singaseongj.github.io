// Runs the main inline script of src/template.html in a node:vm context, with a small stand-in for the parts of a
// DOM that the page's loaders use. No browser and no network, and nothing depends on the clock.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

export const template = readFileSync(new URL('../../src/template.html', import.meta.url), 'utf8');
const mainScript = template.match(/<script>\s*(const translations[\s\S]*?)<\/script>/)[1];

// `writes` counts how often the HTML of an element was set.
class FakeElement {
  constructor() {
    Object.assign(this, { hidden: true, own: '', children: [], html: '', writes: 0 });
  }
  get textContent() {
    return this.own + this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join('');
  }
  set textContent(value) {
    this.own = String(value);
    this.children = [];
  }
  get innerHTML() {
    return this.html;
  }
  set innerHTML(value) {
    this.html = value;
    this.writes += 1;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.own = '';
    this.children = nodes;
  }
  setAttribute() {}
  removeAttribute() {}
}

// `files` maps a path of the site to a data file: a value, a text that is no JSON, an Error for a request that fails, or
// nothing for a file that is missing. It is read at every request, so a test can change it between two loads.
export function loadPage(files = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new FakeElement());
    return elements.get(id);
  };
  const requests = [];
  const fetch = async url => {
    const file = url.split('?')[0];
    requests.push(file);
    const body = files[file];
    if (body instanceof Error) throw body;
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => JSON.parse(typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  const context = vm.createContext({
    URL, fetch, console: { ...console, warn() {}, error() {} },
    document: { addEventListener() {}, getElementById: element, createElement: () => new FakeElement() },
  });
  vm.runInContext(mainScript, context);
  const run = (code, values = {}) => {
    context.args = values;
    return vm.runInContext(code, context);
  };
  return { run, element, requests };
}

// The text that a visitor reads in a piece of HTML. A no-break space is a space, and the sign of a warning has no
// invisible character after it.
export const textOf = html => html
  .replace(/<[^>]*>/g, '')
  .replace(/&nbsp;/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/\uFE0E/g, '');
