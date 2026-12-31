// Run the actual inline journey logic offline, without opening a browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const elements = new Map();
function element() { return { setAttribute() {} }; }
const tabs = Array.from({ length: 3 }, element);
const document = {
  querySelectorAll: () => tabs,
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  },
};
const context = vm.createContext({ document });
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
vm.runInContext(script, context);
const read = expression => vm.runInContext(expression, context);
const get = id => document.getElementById(id);
const step = () => read('route[index]');
const choose = value => get('scenario').onchange({ target: { value } });
const tap = () => get('action').onclick({ target: { id: 'action' } });
const alternate = alt => get('screen').onclick({ target: { dataset: { alt } } });
const expectPath = path => assert.equal(read('route.join(" ")'), path);
const installed = 'msg clip saved install';
const join = 'invite login verify profile ready';

tabs[0].onclick();
expectPath(installed + ' ' + join);
assert.match(get('flow').innerHTML, /Automatic invitation lookup/);
assert.equal(step(), 'clip');
tap();
assert.equal(step(), 'saved');
tap();
assert.equal(step(), 'install');
tap();
assert.equal(step(), 'invite');
assert.doesNotMatch(get('screen').innerHTML, /Robin|backup code|Messages/);
choose('expired');
expectPath('msg expired');
choose('revoked');
expectPath(installed + ' expired');
assert.equal(step(), 'expired');
choose('browser');
expectPath('msg browser install link ' + join);
choose('missing');
expectPath(installed + ' missing link ' + join);
choose('email');
expectPath(installed + ' email invite ready');
assert.match(get('screen').innerHTML, /Verify email/);
for (const variant of ['browser','missing','email']) {
  choose(variant);
  assert.doesNotMatch(get('flow').innerHTML, /Automatic invitation lookup/);
}
tabs[1].onclick();
expectPath('msg invite login verify ready');
tabs[2].onclick();
expectPath('msg invite ready');
alternate('switch');
assert.equal(step(), 'switch');
tap();
assert.equal(step(), 'login');
tabs[2].onclick();
alternate('decline');
tap();
assert.equal(step(), 'closed');
choose('claimed');
assert.equal(step(), 'library');
for (const tab of tabs) {
  tab.onclick();
  choose('expired');
  assert.equal(step(), 'expired');
  assert.doesNotMatch(get('screen').innerHTML, /Accept invitation|Robin/);
  choose('retry');
  tap();
  assert.equal(step(), 'invite');
  for (let n = 0; step() !== 'ready' && n < 8; n++) tap();
  assert.equal(step(), 'ready');
  alternate('library');
  assert.equal(step(), 'library');
  get('back').onclick();
  tap();
  assert.equal(step(), 'record');
  get('reset').onclick();
  assert.equal(step(), 'msg');
}
console.log('Reader journey checks passed. Prototype logic only.');
