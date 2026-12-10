import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {confirmDashboardAction} from '../patch-embedded-confirm.mjs';

function fixture(topLevel = false) {
  const nodes = [];
  class Element {
    children = []; listeners = {}; textContent = ''; removed = false;
    constructor(tagName) { this.tagName = tagName; nodes.push(this); }
    showModal() { this.open = true; }
    close() { this.open = false; this.listeners.close?.(); }
    focus() { this.focused = true; }
    append(...children) { this.children.push(...children); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    remove() { this.removed = true; }
  }
  const win = {confirm(message) { assert.equal(message, 'original?'); return true; }};
  const document = {createElement: tag => new Element(tag), body: new Element('body'), documentElement: {lang:'en'}};
  const fn = runInNewContext('(' + confirmDashboardAction.toString() + ')', {self:win,top:topLevel ? win : {},window:win,document});
  return {nodes, fn};
}

test('standalone UI keeps its native confirmation', async () => {
  const {fn, nodes} = fixture(true); assert.equal(await fn('original?'), true); assert.equal(nodes.length, 1);
});

test('an embedded destructive action needs explicit confirmation; cancel and Escape refuse it', async () => {
  for (const answer of ['cancel','escape','accept']) {
    const {fn,nodes} = fixture(), pending = fn('Delete fixture?'); const dialog = nodes.find(n=>n.tagName==='dialog');
    assert.equal(dialog.open,true);const buttons = nodes.filter(n=>n.tagName==='button'); assert.equal(buttons[0].focused,true);
    if(answer==='escape') dialog.close(); else buttons[answer==='accept'?1:0].listeners.click();
    assert.equal(await pending, answer==='accept');assert.equal(dialog.removed,true);
  }
});
