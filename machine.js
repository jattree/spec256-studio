/* =========================================================================
   machine.js — 48K Spectrum with Spec256 colour shadows.

   Memory  : 64K bytes, low 16K write-protected (ROM).
   Shadows : 64K * 8 colour bytes. RAM shadows come from a .GFX,
             ROM shadows from an optional ROM0.GFX (both verified formats:
             8 colour bytes per memory byte, indexed by bit number LSB-first).
   Video   : the ULA bitmap is read as usual, but each pixel takes its colour
             from the shadow byte rather than the attribute cell.
               index 1-254  that palette colour
               index 0      palette entry 0, i.e. black. NOT "unpainted"
               index 255    see-through: the backdrop if loaded, else the
                            machine's own attribute picture, clash included
             This emulator models 255 as attribute fallback when no backdrop
             is loaded. Shadow propagation remains experimental and should be
             checked against real Spec256 hardware.
   ========================================================================= */
'use strict';

function makeMachine(){
  const mem  = new Uint8Array(0x10000);
  const msh  = new Uint8Array(0x10000*8);
  const keys = new Uint8Array(8).fill(0xFF);      // 8 half-rows, active low
  let border = 0, romLoaded=false;

  let frameStartT = 0;

  /* ---- 128K memory ------------------------------------------------------
     Eight 16K RAM banks. $4000 is always bank 5, $8000 always bank 2, and
     $C000 is whichever bank port $7FFD selects. Rather than route every
     access through a page table (which would mean rewriting every consumer
     of `mem`), we keep `mem` as the live 64K window and copy a bank in and
     out when paging changes. A 16K copy a few times a frame costs nothing
     and keeps the renderer, floating bus and snapshot code untouched.

     The colour shadows stay indexed by 16-bit address, not by bank, because
     a .GFX is 8 x 49152 — it describes the address space, not the banks. */
  const banks = []; for(let i=0;i<8;i++) banks.push(new Uint8Array(0x4000));
  let is128=false, port7FFD=0x10, pagingLocked=false;

  function bankAtC000(){ return port7FFD & 7; }
  function screenBank(){ return (port7FFD & 8) ? 7 : 5; }

  function setPort7FFD(v){
    if(!is128 || pagingLocked) return;
    const old=port7FFD;
    // flush the currently-mapped high bank back to its store
    banks[old & 7].set(mem.subarray(0xC000,0x10000));
    port7FFD = v & 0x3F;
    mem.set(banks[port7FFD & 7], 0xC000);          // page the new one in
    if(((old^port7FFD)&0x10) && rom48 && rom128)   // ROM select changed
      mem.set((port7FFD&0x10) ? rom48 : rom128, 0);
    if(v & 0x20) pagingLocked = true;              // 48K lock, irreversible
  }
  let rom48=null, rom128=null;

  const bus = {
    rd(a){ return mem[a]; },
    wr(a,v){ if(a>=0x4000) mem[a]=v; },
    rdsh(a,out){ const o=a*8; for(let k=0;k<8;k++) out[k]=msh[o+k]; },
    wrsh(a,src){ if(a<0x4000) return; const o=a*8; for(let k=0;k<8;k++) msh[o+k]=src[k]; },
    in(port){
      if(!(port&1)){                              // ULA keyboard
        let r=0xFF;
        const hi=port>>8;
        for(let row=0;row<8;row++) if(!((hi>>row)&1)) r&=keys[row];
        return r&0xBF;                            // no tape input
      }
      if((port&0xFF)===0x1F) return 0x00;         // Kempston: nothing pressed
      return floatingBus();                       // undecoded -> floating bus
    },
    out(port,v){
      // $7FFD is decoded on A15=0 and A1=0 only — games rely on the sloppy decode
      if(is128 && (port & 0x8002)===0){ setPort7FFD(v); return; }
      if(!(port&1)){
        border = v&7;
        // Bit 4 of port $FE is the beeper. Every toggle is a square-wave edge;
        // we timestamp it in T-states and resolve to samples at frame end.
        const lvl = (v&0x10) ? 1 : 0;
        if(lvl !== spkLevel){ audioEdge(lvl); spkLevel = lvl; }
      }
    }
  };

  /* ---- beeper audio ----------------------------------------------------
     The 48K has one bit of sound. Games make tones by toggling it in timed
     loops, so audio quality is entirely a function of *when* each toggle
     happened. We record edges against the CPU clock and render one frame of
     samples at a time, which keeps pitch correct regardless of host speed. */
  const SAMPLE_RATE = 44100;
  const SAMPLES_PER_FRAME = Math.round(SAMPLE_RATE/50);      // 882
  const audio = new Float32Array(SAMPLES_PER_FRAME);
  let spkLevel = 0, audioPos = 0, audioLast = 0;
  function audioEdge(){
    // fill up to the current T-state with the level we were at
    const t = cpu.tstates - frameStartT;
    let idx = Math.floor(t * SAMPLES_PER_FRAME / 69888);
    if(idx > SAMPLES_PER_FRAME) idx = SAMPLES_PER_FRAME;
    const v = spkLevel ? 0.22 : -0.22;
    for(let i=audioPos;i<idx;i++) audio[i]=v;
    audioPos = idx;
  }
  function audioEndFrame(){
    const v = spkLevel ? 0.22 : -0.22;
    for(let i=audioPos;i<SAMPLES_PER_FRAME;i++) audio[i]=v;
    audioPos = 0;
  }

  const cpu = makeZ80(bus);

  /* ---- loading -------------------------------------------------------- */
  function loadROM(bytes){
    if(bytes.length!==0x4000) throw new Error('ROM must be 16384 bytes, got '+bytes.length);
    rom48 = Uint8Array.from(bytes);
    if(!rom128) rom128 = rom48;      // no 128K editor ROM yet; games page ROM1 anyway
    mem.set(bytes,0); romLoaded=true;
  }
  function loadROM128(bytes){
    if(bytes.length!==0x4000) throw new Error('128K ROM0 must be 16384 bytes, got '+bytes.length);
    rom128 = Uint8Array.from(bytes);
    if(is128 && !(port7FFD&0x10)) mem.set(rom128,0);
  }
  function loadGFX(bytes){                        // RAM shadows, $4000-$FFFF
    if(bytes.length!==49152*8) throw new Error('GFX must be 393216 bytes, got '+bytes.length);
    msh.set(bytes,0x4000*8);
  }
  function loadROMGFX(bytes){                     // ROM shadows, $0000-$3FFF
    if(bytes.length!==16384*8) throw new Error('ROM0.GFX must be 131072 bytes, got '+bytes.length);
    msh.set(bytes,0);
  }
  function gfxOut(){ return msh.subarray(0x4000*8, 0x4000*8+49152*8); }

  /* 48K .SNA: 27-byte header, then 49152 bytes of RAM. PC is on the stack. */
  function loadSNA(b){
    if(b.length!==27+49152) throw new Error('48K SNA must be 49179 bytes, got '+b.length);
    const u16=o=>b[o]|(b[o+1]<<8);
    const R=cpu.R;
    R.i=b[0];
    R.l_=b[1];R.h_=b[2]; R.e_=b[3];R.d_=b[4]; R.c_=b[5];R.b_=b[6];
    R.f_=b[7];R.a_=b[8];
    R.l =b[9];R.h =b[10];R.e =b[11];R.d =b[12];R.c =b[13];R.b =b[14];
    R.iy=u16(15); R.ix=u16(17);
    R.iff1=R.iff2=(b[19]&4)?1:0;
    R.r=b[20];
    R.f=b[21];R.a=b[22];
    R.sp=u16(23); R.im=b[25]; border=b[26]&7;
    mem.set(b.subarray(27),0x4000);
    // PC comes off the stack, and the stack pointer moves past it.
    R.pc = mem[R.sp] | (mem[(R.sp+1)&0xFFFF]<<8);
    R.sp = (R.sp+2)&0xFFFF;
    R.halt=0;
  }

  /* Load a 128K .SNA (131,103 bytes).
     Layout: 27-byte header, then the three banks that were mapped at the time
     ($4000=bank5, $8000=bank2, $C000=the selected one), then PC, port $7FFD,
     TR-DOS flag, then the five remaining banks in ascending order.
     Unlike the 48K format, PC is stored explicitly rather than on the stack. */
  function loadSNA128(b){
    const u16=o=>b[o]|(b[o+1]<<8);
    const R=cpu.R;
    R.i=b[0];
    R.l_=b[1];R.h_=b[2]; R.e_=b[3];R.d_=b[4]; R.c_=b[5];R.b_=b[6];
    R.f_=b[7];R.a_=b[8];
    R.l =b[9];R.h =b[10];R.e =b[11];R.d =b[12];R.c =b[13];R.b =b[14];
    R.iy=u16(15); R.ix=u16(17);
    R.iff1=R.iff2=(b[19]&4)?1:0;
    R.r=b[20]; R.f=b[21]; R.a=b[22];
    R.sp=u16(23); R.im=b[25]; border=b[26]&7;
    R.halt=0;

    is128=true; pagingLocked=false;
    const off=27+49152;
    R.pc = u16(off);
    const p7 = b[off+2];

    // the three mapped banks, in address order
    banks[5].set(b.subarray(27,          27+0x4000));
    banks[2].set(b.subarray(27+0x4000,   27+0x8000));
    banks[p7&7].set(b.subarray(27+0x8000,27+0xC000));

    // the other five, ascending, skipping the ones already placed
    let p = off+4;
    for(let n=0;n<8;n++){
      if(n===5||n===2||n===(p7&7)) continue;
      banks[n].set(b.subarray(p,p+0x4000));
      p += 0x4000;
    }
    // build the live window
    mem.set(banks[5],0x4000);
    mem.set(banks[2],0x8000);
    mem.set(banks[p7&7],0xC000);
    port7FFD = p7 & 0x3F;
    if(p7 & 0x20) pagingLocked = true;
    if(rom48 && rom128) mem.set((port7FFD&0x10)?rom48:rom128, 0);
    return {machine:'128K', pc:R.pc, port7FFD:p7, bankAtC000:p7&7,
            rom:(p7&0x10)?'48K BASIC':'128K editor',
            screen:(p7&8)?'shadow (bank 7)':'normal (bank 5)',
            locked:!!(p7&0x20)};
  }

  /* Load a .z80 snapshot (v1, v2 or v3, 48K).
     v1 is a 30-byte header then 48K of RAM, optionally RLE-compressed with
     ED ED <count> <byte>. v2/v3 put PC=0 in the v1 slot, add an extra header,
     then store memory as per-page blocks. Pages 4/5/8 map to $8000/$C000/$4000. */
  function loadZ80(b){
    const u16=o=>b[o]|(b[o+1]<<8);
    const R=cpu.R;
    R.a=b[0]; R.f=b[1];
    R.c=b[2]; R.b=b[3];
    R.l=b[4]; R.h=b[5];
    let pc=u16(6);
    R.sp=u16(8); R.i=b[10];
    let b12=b[12]; if(b12===255) b12=1;
    R.r=(b[11]&0x7F)|((b12&1)?0x80:0);
    border=(b12>>1)&7;
    let compressed=!!(b12&0x20);
    R.e=b[13]; R.d=b[14];
    R.c_=b[15]; R.b_=b[16];
    R.e_=b[17]; R.d_=b[18];
    R.l_=b[19]; R.h_=b[20];
    R.a_=b[21]; R.f_=b[22];
    R.iy=u16(23); R.ix=u16(25);
    R.iff1=b[27]?1:0; R.iff2=b[28]?1:0;
    R.im=b[29]&3;
    R.halt=0;

    // RLE used by both versions
    const expand=(src,from,to,dst,at,limit)=>{
      let o=at, i=from;
      while(i<to && o<at+limit){
        if(b[i]===0xED && i+1<to && b[i+1]===0xED){
          const n=b[i+2], v=b[i+3]; i+=4;
          for(let k=0;k<n && o<at+limit;k++) dst[o++]=v;
        } else dst[o++]=b[i++];
      }
      return o-at;
    };

    if(pc!==0){                                   // ---- version 1 ----
      R.pc=pc;
      if(compressed){
        let end=b.length;                          // strip 00 ED ED 00 marker
        for(let i=b.length-4;i>=30;i--)
          if(b[i]===0x00&&b[i+1]===0xED&&b[i+2]===0xED&&b[i+3]===0x00){ end=i; break; }
        expand(b,30,end,mem,0x4000,49152);
      } else {
        mem.set(b.subarray(30,30+49152),0x4000);
      }
      return {version:1,compressed};
    }

    // ---- version 2 / 3 ----
    const extraLen=u16(30);
    R.pc=u16(32);
    const hw=b[34];
    let p=32+extraLen;
    const pageBase={4:0x8000, 5:0xC000, 8:0x4000};
    const pagesLoaded=[];
    while(p+3<=b.length){
      const len=u16(p), page=b[p+2];
      p+=3;
      const base=pageBase[page];
      if(base!==undefined){
        if(len===0xFFFF) { mem.set(b.subarray(p,p+16384),base); }
        else expand(b,p,p+len,mem,base,16384);
        pagesLoaded.push(page);
      }
      p += (len===0xFFFF) ? 16384 : len;
    }
    if(!pagesLoaded.length) throw new Error('.z80: no 48K pages found (hardware mode '+hw+' — 128K not supported yet)');
    return {version:(extraLen===23?2:3), hw, pages:pagesLoaded};
  }

  /* Write a 48K .SNA of the current machine state. The format stores PC on
     the stack, so SP is pushed down by two and PC written there — the exact
     inverse of loadSNA. Produces a file any Spectrum tool can open. */
  function saveSNA(){
    const R=cpu.R;
    const out=new Uint8Array(27+49152);
    const ram=mem.slice(0x4000);            // copy before we push PC onto it
    const sp=(R.sp-2)&0xFFFF;
    const put=(a,v)=>{ if(a>=0x4000) ram[a-0x4000]=v&255; };
    put(sp,   R.pc&255);
    put(sp+1, (R.pc>>8)&255);
    out[0]=R.i;
    out[1]=R.l_;  out[2]=R.h_;  out[3]=R.e_;  out[4]=R.d_;
    out[5]=R.c_;  out[6]=R.b_;  out[7]=R.f_;  out[8]=R.a_;
    out[9]=R.l;   out[10]=R.h;  out[11]=R.e;  out[12]=R.d;
    out[13]=R.c;  out[14]=R.b;
    out[15]=R.iy&255; out[16]=R.iy>>8;
    out[17]=R.ix&255; out[18]=R.ix>>8;
    out[19]=R.iff2?4:0;
    out[20]=R.r;
    out[21]=R.f;  out[22]=R.a;
    out[23]=sp&255; out[24]=sp>>8;
    out[25]=R.im; out[26]=border;
    out.set(ram,27);
    return out;
  }

  /* ---- video ---------------------------------------------------------- */
  const scrOff=(x,y)=>((y&0xC0)<<5)|((y&0x07)<<8)|((y&0x38)<<2)|(x>>3);

  // Render into an ImageData-style RGBA buffer using the supplied palette.
  /* ---- backdrop --------------------------------------------------------
     Conversions may ship .B00-.B03 backdrops: 320x200 8-bit VGA images shown
     *behind* the Spectrum display. With BkOverFF set — true in 16 of the 18
     published .cfg files — colour index 255 means "transparent" rather than
     being a colour, and the backdrop shows through. The 256x192 Spectrum
     screen sits centred inside the 320x200 frame. */
  let backdrop=null, bkOverFF=true;
  const BK_W=320, BK_H=200, BK_X=(BK_W-256)>>1, BK_Y=(BK_H-192)>>1;
  function loadBackdrop(bytes){
    if(bytes.length!==BK_W*BK_H)
      throw new Error('backdrop must be '+(BK_W*BK_H)+' bytes (320x200), got '+bytes.length);
    backdrop=Uint8Array.from(bytes);
  }
  function setBkOverFF(v){ bkOverFF=!!v; }
  let attrFallback=true;                          // match real Spec256 by default
  function setAttrFallback(v){ attrFallback=!!v; }
  function hasBackdrop(){ return !!backdrop; }

  function render(out,pal){
    let p=0;
    for(let y=0;y<192;y++){
      for(let x=0;x<256;x++){
        const off=0x4000+scrOff(x,y), bit=7-(x&7);   // bank 5 is always at $4000
        let idx = msh[off*8+bit];
        /* Index 0 is unpainted, and the BACKDROP shows through it. That is the
           default route, which is what the option name says: BkOverFF is the
           extra rule that lets index 255 through *as well* — "backdrop over
           FF". This behavior still needs broader hardware verification.

           With no backdrop loaded, index 0 falls back to black, which is
           consistent with the earlier round where clearing every 255 to 0
           against a backdrop-less build turned the whole screen black.

           Index 255 without a backdrop shows the machine's own attribute
           picture, clash and all. */
        const seeThrough = (idx===0) || (idx===255 && bkOverFF);
        if(seeThrough){
          if(backdrop){
            idx = backdrop[(y+BK_Y)*BK_W + (x+BK_X)];
          } else if(idx===255 && attrFallback){
            const a=mem[0x5800+((y>>3)<<5)+(x>>3)];
            const lit=(mem[off]>>bit)&1;
            const c=lit ? (a&7) : ((a>>3)&7);
            const v=(a&0x40)?255:205;
            out[p++]=(c&2)?v:0; out[p++]=(c&4)?v:0; out[p++]=(c&1)?v:0; out[p++]=255;
            continue;
          } else if(idx===255){
            const lit=(mem[off]>>bit)&1, v=lit?255:0;
            out[p++]=v; out[p++]=v; out[p++]=v; out[p++]=255;
            continue;
          }
          // idx 0 with no backdrop falls through to pal[0], i.e. black
        }
        const c=pal[idx];
        out[p++]=c[0]; out[p++]=c[1]; out[p++]=c[2]; out[p++]=255;
      }
    }
  }

  /* ---- timing --------------------------------------------------------- */
  const TS_PER_FRAME = 69888;                     // 48K: 3.5MHz / 50Hz
  const FIRST_PIXEL  = 14335;                     // T-state of the first displayed byte
  const T_PER_LINE   = 224;

  /* Floating bus: an undecoded IN returns whatever the ULA is fetching right
     now — a screen byte or an attribute during the display area, $FF outside
     it. Some games read port $FF to synchronise with the raster and will not
     progress without this behavior. */
  function floatingBus(){
    const t = (cpu.tstates - frameStartT) - FIRST_PIXEL;
    if(t < 0 || t >= 192*T_PER_LINE) return 0xFF;
    const line = (t/T_PER_LINE)|0, x = t % T_PER_LINE;
    if(x >= 128) return 0xFF;                     // horizontal border/retrace
    const cell = x>>2, phase = x&3;
    if(phase===0 || phase===2)                    // bitmap byte
      return mem[0x4000 + scrOff(cell*8,line)];
    return mem[0x5800 + (line>>3)*32 + cell];     // attribute byte
  }

  function runFrame(){
    frameStartT = cpu.tstates;
    const target = frameStartT + TS_PER_FRAME;
    let guard = 4_000_000;
    while(cpu.tstates < target && guard-- > 0) cpu.step();
    cpu.interrupt();
    audioEndFrame();
  }
  function runFrames(n){ for(let i=0;i<n;i++) runFrame(); }

  /* ---- keyboard ------------------------------------------------------- */
  // Spectrum matrix: row index -> the five keys on that half-row.
  const MATRIX=[
    ['Shift','z','x','c','v'],
    ['a','s','d','f','g'],
    ['q','w','e','r','t'],
    ['1','2','3','4','5'],
    ['0','9','8','7','6'],
    ['p','o','i','u','y'],
    ['Enter','l','k','j','h'],
    [' ','Sym','m','n','b'],
  ];
  const KEYPOS={};
  MATRIX.forEach((row,r)=>row.forEach((k,b)=>{ KEYPOS[k.toLowerCase()]=[r,b]; }));
  function key(name,down){
    const p=KEYPOS[String(name).toLowerCase()]; if(!p) return;
    if(down) keys[p[0]] &= ~(1<<p[1]); else keys[p[0]] |= (1<<p[1]);
  }
  function keysUp(){ keys.fill(0xFF); }

  return {
    cpu, mem, msh, bus,
    loadROM, loadROM128, loadGFX, loadROMGFX, loadSNA, loadSNA128, loadZ80, gfxOut,
    banks, get is128(){return is128;}, get port7FFD(){return port7FFD;},
    render, runFrame, runFrames, key, keysUp, saveSNA, loadBackdrop, setBkOverFF, hasBackdrop,
    setAttrFallback,
    audio, SAMPLES_PER_FRAME, SAMPLE_RATE,
    get border(){ return border; },
    get romLoaded(){ return romLoaded; },
    scrOff
  };
}

if(typeof module!=='undefined') module.exports={makeMachine};
