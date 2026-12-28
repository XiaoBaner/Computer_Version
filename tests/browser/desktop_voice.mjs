// Optional, explicit local cloud rehearsal. Use a disposable browser with the
// production audio graph. Do not read any existing profile or record a mic.
export async function rehearseVoice({cdp, evaluate, clickSelector, pressEnter, waitFor, sleep,
                                     setDeviceViewport, rehearsalChooseBg, screenshot, record, room=false}) {
  await setDeviceViewport(1366,768);
  await cdp.call('Page.navigate',{url:'http://127.0.0.1:8424/user'});
  await waitFor(()=>evaluate("document.querySelector('#brand-status')?.textContent.includes('已连接') && !!document.querySelector('#flow-current')?.textContent"),'session ready',30000,120);
  await rehearsalChooseBg(room?'room':'hills');
  await waitFor(()=>evaluate("document.getElementById('v4-speak').getAttribute('aria-disabled') !== 'true'"),'voice available',16000);
  if (await evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') !== 'true'")) await clickSelector('#v4-speak');
  await waitFor(()=>evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') === 'true'"),'voice on',10000);
  await sleep(850);
  await evaluate(`(() => {
    const $=id=>document.getElementById(id), wall=()=>performance.timeOrigin+performance.now();
    const trace=window.__recording={log:[],states:[],audio:[],changes:0,peak:0,ended:0,errors:0};
    const flow=$('flow-current'),stage=$('stage'), wv=$('flow').querySelector('.wv');
    window.addEventListener('error',()=>{trace.errors++});
    const original=AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start=function(when=0,...args){
      const result=original.call(this,when,...args);
      const b=this.buffer;
      if(b?.sampleRate===24000 && b.numberOfChannels===1 && !this.loop && b.duration<2) {
        const pcm=b.getChannelData(0), bytes=new Uint8Array(pcm.length*2);
        const samples=new DataView(bytes.buffer);
        for(let j=0;j<pcm.length;j++)samples.setInt16(j*2, Math.max(-32768,Math.min(32767,Math.round(pcm[j]*32768))),true);
        let raw='';
        for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
        if(!trace.audio.length) trace.origin=wall()-this.context.currentTime*1000;
        trace.audio.push({at:trace.origin+when*1000,bytes:btoa(raw),state:this.context.state});
        this.addEventListener('ended',()=>{trace.ended++},{once:true});
      }
      return result;
    };
    let head;
    new MutationObserver(()=>{
      const content=flow.textContent;
      if(content && head && flow.firstChild!==head)trace.changes++;
      if(content)head=flow.firstChild;
      trace.log.push({at:wall(),text:content});
    }).observe(flow,{childList:true});
    new MutationObserver(()=>trace.states.push({at:wall(),cue:stage.dataset.dialogue})).observe(stage,{attributes:true,attributeFilter:['data-dialogue']});
    new MutationObserver(()=>{trace.peak=Math.max(trace.peak,Number(wv.style.getPropertyValue('--aperture'))||0)}).observe(wv,{attributes:true,attributeFilter:['style']});
  })()`);
  if(record) await cdp.call('Page.startScreencast',{format:'jpeg',quality:88,everyNthFrame:1,maxWidth:1366,maxHeight:768});
  if (room) {
    await sleep(420);
    await clickSelector('[data-id="room.cat"]');
    await sleep(1550);
    await clickSelector('[data-id="room.lamp"]');
    await sleep(900);
  }
  const question='我的课题是让数字人听懂语气、跟着声音做口型。帮我写两句简短的答辩开场白吧。';
  await clickSelector('#v4-input');
  await cdp.call('Input.insertText',{text:question});
  await cdp.call('Input.dispatchMouseEvent',{type:'mouseMoved',x:985,y:295});
  await sleep(560);
  await pressEnter();
  let failure;
  try {
    await waitFor(()=>evaluate("window.__recording.states.some(s=>s.cue==='speaking')"),'actual speaking',24000,90);
    await sleep(420);
    await screenshot('speaking');
    await waitFor(()=>evaluate("window.__recording.states.some(s=>s.cue==='finished')"),'played',36000,140);
    await sleep(480);
  } catch(error) {failure=error.message;}
  if(record) await cdp.call('Page.stopScreencast');
  const trace=await evaluate('window.__recording');
  const {log,states,peak,audio,ended,changes,errors}=trace;
  const text=log.filter(item=>item.text);
  const monotonic=text.every((v,i)=>i===0||v.text.startsWith(text[i-1].text));
  const reply=text.at(-1)?.text || '';
  const original=question.split('。')[0];
  const draftComplete=(reply.match(/[。！？]/gu)||[]).length===2 && !reply.startsWith(original);
  const details={question,reply,draftComplete,monotonic,changes,peak,states:states.map(x=>x.cue),errors,
    pcmBlocks:audio.length,ended,allRunning:audio.every(x=>x.state==='running'),
    msCaptionToPcm:audio.length&&text.length?Math.round(audio[0].at-text[0].at):null,failure};
  console.log(JSON.stringify(details));
  const ok=!!text.length && monotonic && !changes && !errors && !failure && peak>0 &&
    audio.length>0 && ended===audio.length && details.allRunning;
  return {ok:ok && draftComplete,details,audio};
}

export async function encodeReview({frames,audio,dir,encoder}) {
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const {join}=await import('node:path');
  const {writeFile}=await import('node:fs/promises');
  if(!frames.length || !audio.length || !dir || !encoder) throw Error("missing recording input");
  const start=frames[0].at, duration=frames.at(-1).at-start;
  if(!(duration>500 && duration<75000 && Math.abs(start-audio[0].at)<30000))throw Error('capture timestamps');
  const rate=24000, length=Math.round(duration/1000*rate)*2;
  const wav=Buffer.alloc(44+length);
  wav.write('RIFF'); wav.writeUInt32LE(36+length,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);
  wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(length,40);
  for(const block of audio) {
    const offset=44+2*Math.round((block.at-start)*rate/1000);
    if(offset>=44&&offset<wav.length)Buffer.from(block.bytes,'base64').copy(wav,offset);
  }
  const voice=join(dir,'speech.wav');
  await writeFile(voice,wav,{flag:'wx'});
  const ff=spawn(encoder,['-loglevel','error','-n','-framerate','24','-f','image2pipe','-vcodec','mjpeg','-i','pipe:0','-i',voice,
      '-pix_fmt','yuv420p','-c:v','h264_mf','-b:v','7M','-c:a','aac','-b:a','128k','-movflags','+faststart','-shortest',join(dir,'conversation.mp4')],
    {stdio:['pipe','ignore','inherit'],windowsHide:true});
  const done=once(ff,'exit');
  let i=0;
  for(let time=start;time<=start+duration;time+=1000/24) {
    while(i+1<frames.length && frames[i+1].at<=time)i++;
    if(!ff.stdin.write(frames[i].data))await once(ff.stdin,'drain');
  }
  ff.stdin.end();
  if((await done)[0])throw Error('video encoding failed');
  console.log(JSON.stringify({frames:frames.length,ms:Math.round(duration),capturedFps:+(frames.length*1000/duration).toFixed(1)}));
}
