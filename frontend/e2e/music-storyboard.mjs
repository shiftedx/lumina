import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const html = readFileSync(new URL('../../docs/design/music-storyboard.html', import.meta.url), 'utf8');
for (const device of ['iPhone', 'iPad', 'Web', 'TV']) {
  test(device + ' preserves the listening context until explicit consent', (t) => {
    const { window } = new JSDOM(html, { runScripts: 'dangerously' });
    t.after(() => window.close());
    const doc = window.document;
    const find = selector => doc.querySelector(selector);
    const click = label => [...doc.querySelectorAll('button')].find(b => b.textContent === label).click();
    const change = (selector, value, type = 'change') => {
      find(selector).value = value;
      find(selector).dispatchEvent(new window.Event(type));
    };
    const press = key => doc.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
    const escape = () => press('Escape');
    change('#surface', device);
    if (device === 'TV') assert.equal(doc.activeElement, find('#play'));
    find('#long').click();
    find('#large').click();
    const seek = find('#seek');
    change('#seek', '120', 'input');
    assert.match(find('#time').textContent, /Preview · 2:00 elapsed · 2:00 remaining/);
    assert.match(find('#detail').textContent, /1:02/);
    click('Cancel seek');
    assert.equal(seek.value, '62');
    change('#seek', '90', 'input');
    click('Seek here');
    change('#seek', '151', 'input');
    click('Output');
    change('#surface', device === 'TV' ? 'Web' : 'TV');
    assert.equal(seek.value, '90');
    assert.equal(find('#apply').disabled, true);
    assert.doesNotMatch(find('#time').textContent, /Preview/);
    change('#surface', device);
    if (device === 'TV') {
      // JSDOM has no layout. Supply a scroll range for the directional handoff.
      const detail = find('#detail');
      Object.defineProperties(detail, { clientHeight: { value: 100 }, scrollHeight: { value: 230 } });
      for (const label of ['Info', 'Output']) {
        click(label);
        assert.equal(doc.activeElement, find('#detail'));
        press('ArrowUp');
        assert.equal(doc.activeElement.textContent, label);
        click(label);
        press('ArrowDown');
        assert.ok(detail.scrollTop > 0);
        assert.equal(doc.activeElement, detail);
        press('ArrowUp');
        assert.equal(detail.scrollTop, 0);
        press('ArrowDown');
        press('ArrowDown');
        assert.equal(detail.scrollTop, 130);
        press('ArrowDown');
        assert.equal(doc.activeElement, find('#back'));
        press('ArrowUp');
        assert.equal(doc.activeElement, find('#detail'));
        escape();
        assert.equal(doc.activeElement.textContent, label);
      }
    }
    for (const art of ['Bright', 'Dark', 'Absent', 'Delayed']) {
      change('#art', art);
      click(device === 'TV' ? 'Info' : 'Credits');
      assert.match(find('#detail').textContent, /Producer/);
      escape();
      assert.equal(doc.activeElement.textContent, device === 'TV' ? 'Info' : 'Credits');
      click('Output');
      change('#route', 'Failed');
      assert.match(find('#detail').textContent, /Delivered format unknown.*Unavailable/);
      click('Back');
      assert.equal(doc.activeElement.textContent, 'Output');
      assert.equal(find('#seek'), seek);
      assert.equal(seek.value, '90');
    }
    click('Deliver delayed art');
    assert.equal(find('#sleeve').textContent, 'LO');
    click('Next');
    assert.match(find('#status').textContent, /Waiting/);
    click('Play album');
    assert.equal(doc.activeElement.textContent, 'Keep queue');
    escape();
    assert.equal(doc.activeElement, find('#play'));
    click('Queue');
    assert.match(find('#detail').textContent, /Pending request/);
    click('Repeat all');
    assert.equal(find('#repeat').getAttribute('aria-pressed'), 'true');
    click('Back');
    click('Play album');
    click('Replace and play');
    assert.equal(seek.value, '0');
    click('Queue');
    assert.doesNotMatch(find('#detail').textContent, /Pending request/);
  });
}
