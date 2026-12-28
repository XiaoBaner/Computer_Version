import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {estimate}=createRequire(import.meta.url)('../../web/avatar-preview/v4/scene-light.js');
test('edge light follows sky direction, without altering uploaded portrait pixels',()=>{
  const warm=[255,175,97,255],dark=[0,0,0,255];
  const a=estimate([...warm,...dark],2,1),b=estimate([...dark,...warm],2,1);
  assert.ok(a.direction<0 && b.direction>0);
  assert.equal(a.exposure,b.exposure);
  assert.ok(a.heat>0);
});
test('a dark sky does not black out the face',()=>{
  for(const rgba of [[0,0,0,0],[0,0,0,255],[255,255,255,255]]) {
    const light=estimate(rgba,1,1);
    assert.ok(light.exposure>=.86 && light.exposure<=1.025);
    assert.equal(light.direction,0);
    assert.equal(light.heat,0);
  }
});
