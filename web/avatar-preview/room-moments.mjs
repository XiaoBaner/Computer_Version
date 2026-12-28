const art = `
<svg width="0" height="0" aria-hidden="true" style="position:absolute">
 <defs>
  <linearGradient id="oak" x2=".14" y2="1"><stop stop-color="#d6a976"/><stop offset=".36" stop-color="#ae7147"/><stop offset="1" stop-color="#613d2b"/></linearGradient>
  <linearGradient id="jade"><stop stop-color="#8a9f8d"/><stop offset=".28" stop-color="#e6edcf"/><stop offset=".6" stop-color="#c7d4b9"/><stop offset="1" stop-color="#728574"/></linearGradient>
  <linearGradient id="paper" x2=".35" y2="1"><stop stop-color="#ffe6a0"/><stop offset=".5" stop-color="#fff1b9"/><stop offset="1" stop-color="#edc783"/></linearGradient>
  <linearGradient id="brass"><stop stop-color="#896738"/><stop offset=".55" stop-color="#fff0b1"/><stop offset="1" stop-color="#916331"/></linearGradient>
  <radialGradient id="disc"><stop stop-color="#18191c"/><stop offset=".56" stop-color="#3b3732"/><stop offset=".68" stop-color="#222"/><stop offset=".93" stop-color="#373531"/><stop offset="1" stop-color="#181818"/></radialGradient>
 </defs>
</svg>
<svg aria-hidden="true" class="desk-wood" viewBox="0 0 300 125" preserveAspectRatio="none">
 <path fill="url(#oak)" d="M21 27h14l-7 98h-7zM265 27h14v98h-7z"/>
 <path fill="#523326" d="M14 23h272v22H14z"/><path fill="url(#oak)" d="M9 19h282v20H9z"/>
 <path fill="#c99868" d="M20 2h260l18 20H2z"/><rect y="21" width="300" height="8" rx="3" fill="url(#oak)"/>
 <path stroke="#f9d9a7" opacity=".52" d="M2 21h296M28 6l100 1M151 15l120-2"/>
</svg>
<button type="button" class="memo" aria-label="写便签" title="写便签">
 <svg viewBox="0 0 84 95" aria-hidden="true">
  <g transform="rotate(-6 42 50)">
   <path fill="#6b4938" d="M15 20h54l9 64H6z"/><path fill="#96684b" d="M19 23h47l7 57H9z"/>
   <path fill="url(#paper)" d="M11 14h59l-2 59-13 10H9z"/>
   <path fill="#ca9d61" d="M55 83l1-12 12 2z"/><path fill="#ab6e4f" d="M31 9h19v11H31z"/>
   <path stroke="#9a7345" opacity=".62" stroke-width="2" d="M21 39h38M21 49h34M21 59h22"/>
   <path d="M43 66l23-42 5 3-23 42-7 5z" fill="#4e6954"/><path d="M43 66l5 3-7 5z" fill="#e7b67d"/>
  </g>
 </svg>
</button>
<button type="button" class="tea" aria-label="喝口茶，休息一下" title="喝口茶，休息一下">
 <svg viewBox="0 0 94 98" aria-hidden="true">
  <ellipse cx="46" cy="84" rx="43" ry="8" fill="#583622" opacity=".3"/>
  <ellipse cx="45" cy="80" rx="42" ry="8" fill="url(#jade)"/><ellipse cx="45" cy="78" rx="39" ry="6" fill="#e6e1c5"/>
  <path d="M65 49Q93 41 83 62Q79 69 64 67" stroke="url(#jade)" fill="none" stroke-width="7"/>
  <path d="M12 43Q14 80 36 81H51Q70 77 71 43" fill="url(#jade)"/>
  <ellipse cx="41.5" cy="43" rx="30" ry="7.3" fill="#fff2d2"/><ellipse cx="41.5" cy="44" rx="27" ry="5.4" fill="#814727"/>
  <ellipse cx="38" cy="45" rx="22" ry="3" fill="#bc7636"/><path stroke="#ffecc0" d="M20 44q6-3 18-3" fill="none"/>
  <g class="steam" stroke="white" stroke-linecap="round" stroke-width="3.5" fill="none"><path d="M30 34C15 22 43 16 29 6"/><path d="M47 35C34 22 60 23 47 11"/></g>
 </svg>
</button>
<button type="button" class="vinyl" aria-label="播放唱片" title="播放唱片" aria-pressed="false">
 <svg viewBox="0 0 142 108" aria-hidden="true">
  <rect x="11" y="19" width="120" height="53" rx="6" fill="url(#oak)"/>
  <rect x="16" y="23" width="110" height="45" rx="3" fill="#664838"/>
  <path fill="#dfbb83" d="M10 56h121l9 27H2z"/>
  <rect x="2" y="80" width="138" height="21" rx="4" fill="url(#oak)"/>
  <path d="M11 101h16m88 0h16" stroke="#423129" stroke-width="5"/>
  <path d="M16 87h61M16 91h61M16 95h61" stroke="#512e21" stroke-width="2"/>
  <circle cx="115" cy="90" r="7" fill="url(#brass)"/><circle class="diode" cx="95" cy="90" r="2.6" fill="#482f20"/>
  <g transform="translate(60 64) scale(1 .34)">
   <circle r="48" fill="url(#disc)"/><circle r="45" stroke="#776f60" fill="none"/>
   <g class="grooves"><path d="M0 0L-47 -4-38 -27zM0 0L47 4 38 27z" fill="#eee6c8" opacity=".25"/>
   <circle r="16" fill="#c4774e"/><circle cy="-9" r="3" fill="#f5e5bc"/><circle r="4" fill="#ffeeb2"/></g>
  </g>
  <circle cx="117" cy="55" r="6" fill="url(#brass)"/>
  <path d="M117 54l-5 12-25 6" stroke="url(#brass)" stroke-width="4" fill="none"/>
  <path d="M81 73l10-2" stroke="#39342a" stroke-width="5"/>
 </svg>
</button>`;

export function composeLetter({turns, tea, music, cat, lamp, note = "", include, place}) {
  const greeting = turns ? "谢谢你把今天的一段时光留给我。" : "很高兴今天与你见面。";
  const memory = tea && music ? "茶还温着，唱片转过一圈又一圈。" :
    cat ? "你摸过的那只猫，也在这封信上占了个位置。" :
    tea ? "把刚才那杯茶的暖意，也装进信封里。" :
    music ? "把刚才那张唱片，画在信封的背面吧。" :
    lamp ? "信纸上这一点暖色，就当是你刚才点亮的那盏灯。" : "";
  const placeLine = place ? "这封信的邮戳，就用「" + place + "」吧。" : "";
  const closing = turns ? "下回见，开心的事可以先讲，没想好怎么说的也可以慢慢来。" :
    "下次见面，想聊就聊，想安静坐一会儿也好。";
  return [greeting, placeLine, memory,
    include && note.trim() ? "你留给自己的话\n「" + note.trim() + "」" : "", closing].filter(Boolean);
}

// Only the selected value can reach preview, PNG or the explicit save callback.
export function letterPreview(lines, choices, index) {
  if (!Number.isInteger(index) || index < 0 || index >= choices.length) return lines.slice();
  return [lines[0], "你选的那句话\n「" + choices[index] + "」", ...lines.slice(1)];
}

// A short original music-box loop. Schedule against audio time, never microphone input.
function player() {
  let ctx,master,clock,beat,next,quiet=false;
  const phrases=[[50,57,66,69,73,69,66,0],[47,54,62,66,69,66,62,0],
    [43,50,59,62,69,66,62,0],[45,52,61,64,69,64,61,0]];
  function schedule() {
    if (!ctx || ctx.state!=="running") return;
    next=Math.max(next,ctx.currentTime+.025);
    while(next<ctx.currentTime+.65){
      const index=beat%8, group=phrases[Math.floor(beat/8)%4];
      const notes=index===0 ? [group[0],group[2]+12] : [group[index]];
      for(const midi of notes) {
        if(!midi) continue;
        const tone=ctx.createOscillator(),env=ctx.createGain();
        tone.frequency.value=440*2**((midi-69)/12);
        env.gain.setValueAtTime(0,next);
        env.gain.linearRampToValueAtTime(midi<55?.22:.14,next+.055);
        env.gain.exponentialRampToValueAtTime(.0001,next+2.95);
        tone.connect(env).connect(master);
        tone.start(next);tone.stop(next+3);
      }
      next+=.51;beat++;
    }
  }
  function duck(value) {
    quiet=value;
    if(master)master.gain.setTargetAtTime(quiet?.026:.16,ctx.currentTime,.09);
  }
  function stop(){
    clearInterval(clock);
    const old=ctx;
    if(!old)return;
    master.gain.setTargetAtTime(0,old.currentTime,.022);
    ctx=master=null;
    setTimeout(()=>old.close().catch(()=>{}),130);
  }
  return {duck,stop,async start(){
    const current=ctx=new AudioContext();
    master=current.createGain();
    master.gain.value=quiet?.026:.16;
    master.connect(current.destination);
    await current.resume();
    if(ctx!==current)return;
    beat=0;next=current.currentTime+.04;
    schedule();clock=setInterval(schedule,240);
  }};
}

export function bindMoments(stage, gaze, level, blink, mixer) {
  const get=s=>document.querySelector(s);
  const desk=document.createElement("div");
  desk.className="tea-desk";desk.innerHTML=art;
  stage.append(desk);
  const memo=desk.querySelector(".memo"), cup=desk.querySelector(".tea"), record=desk.querySelector(".vinyl");
  const box=document.createElement("form");
  box.className="memo-sheet";box.hidden=true;
  box.innerHTML=`<label>给自己留句话<textarea maxlength="80" rows="2" placeholder="写一件想记住的小事…" autocomplete="off"></textarea></label>
    <label><input type="checkbox"> 写进结束时的回信</label>
    <small>仅本次页面可见，不发送给数字人。结束时清空。</small>
    <div><button type="button" data-remove>清空</button><button type="button" data-back>取消</button><button class="primary">放回桌上</button></div>`;
  get(".dialog-scroll").prepend(box);
  const field=box.querySelector("textarea"),check=box.querySelector("input");
  const photo=get("#avatar");
  const data={note:"",include:false,tea:false,music:false,turns:0};
  const music=mixer ?? player();
  let playing=false,done=false,hotTimer,fadeTimer,touchAt=-Infinity;
  const bubble=document.createElement("div");
  bubble.className="object-note";bubble.setAttribute("role","status");stage.append(bubble);
  function say(text,ms=2050){
    clearTimeout(fadeTimer);bubble.textContent=text;
    fadeTimer=setTimeout(()=>bubble.textContent="",ms);
  }
  function syncSound(value) {
    playing=value;
    record.setAttribute("aria-pressed",String(value));
    record.title=value?"停止唱片":"播放唱片";
    record.setAttribute("aria-label",record.title);
    if(!value)music.stop();
  }
  function arrange(){
    const kind=stage.querySelector(".scenery-layer")?.dataset.kind;
    desk.hidden=done||Boolean(kind&&kind!=="room"&&kind!=="original");
    desk.classList.toggle("other-side",kind==="room" || Boolean(stage.querySelector(".room-kitten")));
    if(desk.hidden&&playing)syncSound(false);
  }
  const watcher=new MutationObserver(arrange);
  watcher.observe(stage,{childList:true});arrange();
  memo.onclick=()=>{
    gaze.look(memo);field.value=data.note;check.checked=data.include;
    box.hidden=false;box.parentElement.scrollTop=0;field.focus({preventScroll:true});
  };
  function closeNote(){
    field.value="";check.checked=false;box.hidden=true;memo.focus({preventScroll:true});
  }
  box.querySelector("[data-back]").onclick=closeNote;
  function save(text) {
    data.note=text;data.include=!!text&&check.checked;
    memo.classList.toggle("written",!!text);
    memo.title=text?"查看便签":"写便签";memo.setAttribute("aria-label",memo.title);
    closeNote();say(text?"便签已放好":"便签已清空");
  }
  box.onsubmit=e=>{e.preventDefault();save(field.value.trim())};
  box.querySelector("[data-remove]").onclick=()=>save("");
  cup.onclick=()=>{
    clearTimeout(hotTimer);gaze.look(cup);
    data.tea=true;
    cup.classList.remove("hot");void cup.offsetWidth;cup.classList.add("hot");
    say("喝口茶吧，慢慢来。",3000);
    hotTimer=setTimeout(()=>cup.classList.remove("hot"),4600);
  };
  record.onclick=async()=>{
    gaze.look(record);
    if(playing){syncSound(false);say("唱片已停下");return}
    syncSound(true);
    try{
      await music.start();
      if(playing){data.music=true;say("正在播放 · 窗边琴声")}
    }catch{syncSound(false);say("暂时无法播放唱片")}
  };
  function touch(e) {
    if(done||performance.now()-touchAt<1500)return;

    const rect=photo.getBoundingClientRect();
    if(e.detail && e.clientY>=rect.top+rect.height*.405)return;
    touchAt=performance.now();
    if(["ready","listening","waiting"].includes(stage.dataset.state)&&level()==="full"&&get("#listen-move").checked){
      gaze.center();blink();
    }
    say("嗨，很高兴见到你。",1550);
    if(level()==="full"){
      const glint=document.createElement("i");
      glint.className="touch-glint";glint.setAttribute("aria-hidden","true");
      const bounds=stage.getBoundingClientRect();
      glint.style.left=((e.detail?e.clientX:rect.left+rect.width*.76)-bounds.left)+"px";
      glint.style.top=((e.detail?e.clientY:rect.top+rect.height*.48)-bounds.top)+"px";
      stage.append(glint);setTimeout(()=>glint.remove(),920);
    }
  }
  photo.addEventListener("click",touch);
  photo.addEventListener("keydown",e=>{if(!e.repeat&&[" ","Enter"].includes(e.key))touch(e)});
  window.addEventListener("pagehide",()=>syncSound(false));
  return {
    playback(on){music.duck(on)},
    finish(turns){
      done=true;watcher.disconnect();desk.hidden=true;syncSound(false);
      clearTimeout(hotTimer);clearTimeout(fadeTimer);bubble.remove();
      const lines=composeLetter({...data,turns});
      data.note="";field.value="";box.remove();
      return lines;
    }
  };
}

export function showLetter(lines, turns, source, options = {}) {
  // 03.9: the reply card signs with the source role frozen for the session's
  // turns; it must never impersonate Psyche for another role (e.g. Lin).
  const src = source && typeof source === "object" ? source : {};
  const roleName = typeof src.roleName === "string" && src.roleName ? src.roleName : "助手";
  const roleId = typeof src.roleId === "string" ? src.roleId : "";
  const brand = roleId === "psyche" ? "Psyche" : roleName;
  const title = roleName + "的回信";
  const dialog=document.createElement("dialog");
  dialog.className="letter-wrap";
  dialog.dataset.sourceRole=roleId;
  dialog.dataset.sourceName=roleName;
  dialog.setAttribute("aria-label",title);
  dialog.innerHTML=`<article><header><span></span><time></time></header>
    <h2></h2><section aria-live="polite"></section><footer></footer></article>
    <p class="letter-source"></p>
    <div><button type="button">收起并清除</button>${options.onSave ? '<button type="button" data-save-letter>保存到本机</button>' : ''}<button type="button" class="primary">生成图片</button></div>`;
  const stamp=new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"long",day:"numeric"}).format(new Date());
  const date=stamp+(turns?"　·　"+turns+" 次分享":"");
  dialog.querySelector("time").textContent=date;
  dialog.querySelector("header span").textContent=brand;
  dialog.querySelector("h2").textContent=title;
  dialog.querySelector("footer").textContent="下次见　·　"+roleName;
  const sourceLine = dialog.querySelector(".letter-source");
  sourceLine.textContent = "来源："+roleName+(options.onSave ? "。预览仅在本页，点“保存到本机”才写入档案。" : "");
  dialog.querySelector("button").onclick=()=>dialog.close();
  const saveLetterBtn = dialog.querySelector("[data-save-letter]");
  const choices = options.choices || [];
  const section = dialog.querySelector("section");
  let selection = -1;
  let visibleLines = lines.slice();
  function renderLines() {
    visibleLines = letterPreview(lines, choices, selection);
    section.replaceChildren();
    visibleLines.forEach((text, i) => {
      const p = document.createElement("p");
      if (selection >= 0 && i === 1) p.className = "letter-quote";
      p.textContent = text;
      section.append(p);
    });
  }
  renderLines();
  if (choices.length && saveLetterBtn) {
    const picker = document.createElement("details");
    picker.className = "letter-picker";
    picker.innerHTML = '<summary>选一句我说过的话</summary><fieldset><legend>只选一句写进信里</legend></fieldset>';
    sourceLine.before(picker);
    const field = picker.querySelector("fieldset");
    const summary = picker.querySelector("summary");
    picker.ontoggle = () => {
      // Do not mount the user's other messages in a closed dialog or a hidden list.
      field.querySelectorAll("label").forEach(label => label.remove());
      if (!picker.open) return;
      ["不引用原话", ...choices].forEach((text, i) => {
        const label = document.createElement("label");
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "letter-choice";
        radio.autocomplete = "off";
        radio.checked = i - 1 === selection;
        radio.onchange = () => {
          if (!radio.checked) return;
          selection = i - 1;
          summary.textContent = selection < 0 ? "选一句我说过的话" : "更换或移除这句话";
          // A change cancels any earlier overwrite confirmation.
          saveLetterBtn.disabled = false;
          delete saveLetterBtn.dataset.confirm;
          saveLetterBtn.textContent = "保存到本机";
          renderLines();
        };
        label.append(radio, text);
        field.append(label);
      });
    };
  }
  if (saveLetterBtn) saveLetterBtn.onclick=()=>{
    if (options.needsOverwriteConfirm?.() && saveLetterBtn.dataset.confirm !== "1") {
      saveLetterBtn.dataset.confirm = "1";
      saveLetterBtn.textContent = "再次点击覆盖旧回信";
      return;
    }
    let ok = false;
    try { ok = options.onSave?.(visibleLines.slice()) === true; } catch (error) { ok = false; }
    saveLetterBtn.disabled = ok;
    saveLetterBtn.textContent = ok ? "已保存到本机" : "未保存";
  };
  dialog.onclose=()=>{dialog.remove();document.querySelector("#restart-session")?.focus()};
  dialog.querySelector(".primary").onclick=()=>{
    const image=document.createElement("canvas");
    const ctx=image.getContext("2d");
    const rows=[];
    ctx.font="34px serif";
    for(const text of visibleLines){
      for(const paragraph of text.split("\n")){
        let row="";
        for(const ch of paragraph){
          if(ctx.measureText(row+ch).width>802){rows.push(row);row=""}
          row+=ch;
        }
        rows.push(row);
      }
      rows.push("");
    }
    image.width=1000;image.height=405+rows.length*54;
    ctx.fillStyle="#faf4e5";ctx.fillRect(0,0,image.width,image.height);
    ctx.strokeStyle="#b8a77f";ctx.lineWidth=2;ctx.strokeRect(38,38,924,image.height-76);
    ctx.fillStyle="#846644";ctx.font="28px serif";ctx.fillText(brand+"     /     "+date,96,120);
    ctx.fillStyle="#284d40";ctx.font="bold 56px serif";ctx.fillText(title,96,224);
    ctx.fillStyle="#39382e";ctx.font="34px serif";
    rows.forEach((row,i)=>ctx.fillText(row,96,320+i*54));
    ctx.textAlign="right";ctx.fillStyle="#476553";ctx.fillText("下次见　·　"+roleName,900,image.height-102);
    const link=document.createElement("a");link.download=title+"-"+stamp+".png";
    const png=document.createElement("img");
    png.alt="回信图片，可右键或长按另存";
    png.src=image.toDataURL("image/png");
    dialog.querySelector("article").replaceWith(png);
    dialog.querySelector(".letter-picker")?.remove();
    sourceLine.textContent="图片已在本页生成。";
    link.href=png.src;
    link.textContent="下载回信 PNG";
    dialog.querySelector(".primary").replaceWith(link);
    link.focus();
  };
  document.body.append(dialog);dialog.showModal();
}
