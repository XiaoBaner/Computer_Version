import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MESSAGE_LIMIT, tooLong, sendsOnEnter } from '../../web/avatar-preview/v4/composer.mjs';

test('multiline editor preserves the whole draft at and over the code point limit', async () => {
  const html = await readFile(new URL('../../web/avatar-preview/v4/index.html', import.meta.url), 'utf8');
  const input = html.match(/<textarea\b[^>]*\bid="v4-input"[^>]*>/)?.[0];
  assert.ok(input);
  assert.doesNotMatch(input, /maxlength/i);
  assert.match(input, /aria-errormessage="composer-limit"/);
  assert.doesNotMatch(input, /aria-describedby="composer-limit"/);
  assert.equal(MESSAGE_LIMIT, 8000);
  const atLimit = '😊'.repeat(7996) + '今天\n好';
  assert.equal(tooLong(atLimit), false);
  assert.equal(tooLong(atLimit + '。'), true);
  assert.equal(tooLong('文'.repeat(8001)), true);
  assert.equal(tooLong('a'.repeat(7999) + '\u0301'), false);
});

test('only an unmodified line break may submit a draft outside IME composition', () => {
  const enter = { key: 'Enter' };
  assert.equal(sendsOnEnter(enter, false), true);
  assert.equal(sendsOnEnter(enter, true), false);
  for (const extra of [{ shiftKey:true }, { keyCode:229 }, { which:229 }, { isComposing:true },
    { defaultPrevented:true }, { key:'Process' }, { key:'ArrowDown' }]) {
    assert.equal(sendsOnEnter({...enter,...extra}, false), false);
  }
});
