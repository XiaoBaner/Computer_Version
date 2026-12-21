import {test} from 'node:test';
import assert from 'node:assert/strict';
import {refineMatte, finishEdges, enhanceFace} from '../../web/avatar-preview/portrait-matte.mjs';
import {textureSize} from '../../web/avatar-preview/photo-fit.mjs';
test('high resolution images keep detail, textures remain bounded',()=>{
  assert.deepEqual(textureSize(1720,2180),[1720,2180]);
  assert.deepEqual(textureSize(720,960),[720,960]);
  for(const [w,h] of [[6000,4000],[4000,6000],[1400,7000]]){
    const [x,y]=textureSize(w,h);
    assert.ok(x*y<=4000000 && Math.max(x,y)<=3072);
  }
});
test('legacy ID photo: decontaminate blue rim without removing navy clothing',()=>{
  const w=120,h=150,data=new Uint8ClampedArray(w*h*4);
  for(let y=10;y<h;y++)for(let x=20;x<100;x++){
    const rgba=y>100?[18,39,75,255]:x<23||x>96?[19,164,228,255]:[45,38,37,255];
    data.set(rgba,4*(y*w+x));
  }
  finishEdges(data,w,h,100,95);
  assert.ok(data[(w*40+21)*4+3]<20);
  assert.equal(data[(w*40+40)*4+3],255);
  assert.ok(data[(w*123+24)*4+3]>235);
});
test('a coarse mask is interpolated at texture resolution and never fills transparent regions',()=>{
  const w=120,h=130,data=new Uint8ClampedArray(w*h*4).fill(180);
  for(let i=0;i<w*h;i++)data[4*i+3]=i%w<8?0:255;
  const mask={width:3,height:1,getAsFloat32Array:()=>new Float32Array([0,1,0])};
  refineMatte(data,w,h,mask,100);
  assert.equal(data[3],0);assert.equal(data[60*4+3],255);
  assert.ok(data[40*4+3]>0&&data[40*4+3]<255);
});
test('sharpening retains transparency and adds contrast to a soft brow edge',()=>{
  const w=150,h=150,data=new Uint8ClampedArray(w*h*4);
  for(let i=0;i<w*h;i++){const v=i%w<75?85:125;data.set([v,v,v,255],i*4);}
  const p=[];p[33]=[45,75];p[263]=[105,75];
  enhanceFace(data,w,h,p,130);
  assert.ok(data[(w*75+74)*4]<85 && data[(w*75+75)*4]>125);
  assert.ok(data.every((v,i)=>i%4!==3||v===255));
});
