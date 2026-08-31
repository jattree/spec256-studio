/* =========================================================================
   z80.js — Z80 CPU with Spec256 colour propagation.

   Every 8-bit register carries 8 shadow bytes: one 8-bit colour index per
   pixel of the byte it holds, indexed by BIT NUMBER (LSB first), matching
   the .GFX layout  GFX[addr*8 + k] = colour of bit k.

   When the game moves, shifts, masks or ORs a graphic byte, the shadow
   bytes travel with it. That is the whole trick: the game is never patched,
   the colour simply follows its own data onto the screen.

   Propagation rules for the logic ops are documented at each site. They are
   reasoned reconstructions, not copied from Spec256, and are the part most
   likely to need tuning against known-good conversions.
   ========================================================================= */
'use strict';

function makeZ80(bus){
  // bus: { rd(a), wr(a,v), rdsh(a,out), wrsh(a,src), in(port), out(port,v) }

  const S = {};                       // shadow bytes per 8-bit register
  for(const r of ['a','b','c','d','e','h','l','i','w']) S[r]=new Uint8Array(8);
  const tmp=new Uint8Array(8), tmp2=new Uint8Array(8);
  const cp=(d,s)=>{ for(let i=0;i<8;i++) d[i]=s[i]; };
  const zero=d=>{ for(let i=0;i<8;i++) d[i]=0; };

  const R={a:0,f:0,b:0,c:0,d:0,e:0,h:0,l:0,
           a_:0,f_:0,b_:0,c_:0,d_:0,e_:0,h_:0,l_:0,
           ix:0,iy:0,sp:0xFFFF,pc:0,i:0,r:0,
           iff1:0,iff2:0,im:0,halt:0};
  const S_={};                        // shadows for the alternate set
  for(const r of ['a','b','c','d','e','h','l']) S_[r]=new Uint8Array(8);

  let tstates=0;
  let carrySh=0;      // colour of the pixel currently held in the carry flag

  /* ---- flags ---------------------------------------------------------- */
  const FS=0x80,FZ=0x40,F5=0x20,FH=0x10,F3=0x08,FPV=0x04,FN=0x02,FC=0x01;
  const parity=new Uint8Array(256);
  for(let i=0;i<256;i++){ let p=0,v=i; while(v){p^=v&1;v>>=1;} parity[i]=p?0:FPV; }
  const sz53=new Uint8Array(256), sz53p=new Uint8Array(256);
  for(let i=0;i<256;i++){
    sz53[i]=(i&(FS|F5|F3))|(i?0:FZ);
    sz53p[i]=sz53[i]|parity[i];
  }

  /* ---- register pair helpers ------------------------------------------ */
  const bc=()=>(R.b<<8)|R.c, de=()=>(R.d<<8)|R.e, hl=()=>(R.h<<8)|R.l;
  const setbc=v=>{R.b=v>>8&255;R.c=v&255}, setde=v=>{R.d=v>>8&255;R.e=v&255},
        sethl=v=>{R.h=v>>8&255;R.l=v&255};

  /* ---- memory with shadows -------------------------------------------- */
  function rd(a){ return bus.rd(a&0xFFFF); }
  function wr(a,v){ bus.wr(a&0xFFFF,v&255); }
  function rdShTo(a,dst){ bus.rdsh(a&0xFFFF,dst); }
  function wrShFrom(a,src){ bus.wrsh(a&0xFFFF,src); }

  function fetch(){ const v=rd(R.pc); R.pc=(R.pc+1)&0xFFFF; return v; }

  /* Immediate literals carry no colour source. In particular, treating the
     operand byte's GFX entry as a shadow is not equivalent to the eight-lane
     graphical-Z80 implementation: it changes the graphical CPUs' actual
     register values and can corrupt later addressing and control flow. */
  function immFetch(dst){ const v=fetch(); zero(dst); return v; }
  function fetch16(){ const lo=fetch(),hi=fetch(); return lo|(hi<<8); }

  /* Stack blitting: games point SP at the screen and PUSH graphics into it,
     two bytes at a time — the fastest fill a Z80 can manage. So PUSH/POP of a
     register pair must carry the colour shadows with the data, or every pixel
     drawn that way arrives uncoloured. shHi/shLo are optional; CALL, RST and
     interrupt pushes are return addresses and deliberately carry none. */
  function push(v,shHi,shLo){
    R.sp=(R.sp-1)&0xFFFF; wr(R.sp,v>>8);   if(shHi) wrShFrom(R.sp,shHi); else { zero(tmp2); wrShFrom(R.sp,tmp2); }
    R.sp=(R.sp-1)&0xFFFF; wr(R.sp,v&255);  if(shLo) wrShFrom(R.sp,shLo); else { zero(tmp2); wrShFrom(R.sp,tmp2); }
  }
  function pop(shHi,shLo){
    const lo=rd(R.sp); if(shLo) rdShTo(R.sp,shLo); R.sp=(R.sp+1)&0xFFFF;
    const hi=rd(R.sp); if(shHi) rdShTo(R.sp,shHi); R.sp=(R.sp+1)&0xFFFF;
    return lo|(hi<<8);
  }

  /* ---- 8-bit register file access, with shadows ----------------------- */
  const RN=['b','c','d','e','h','l',null,'a'];   // index 6 = (HL)
  function getR(i,ixy,disp){
    if(i===6){ const a=ixy===null?hl():((ixy+disp)&0xFFFF); rdShTo(a,tmp); return {v:rd(a),sh:tmp,addr:a}; }
    let n=RN[i];
    if(ixy!==null && (i===4||i===5)) n = (i===4?'h':'l');   // IXh/IXl handled by caller
    return {v:R[n],sh:S[n],addr:-1};
  }
  function setR(i,val,sh,ixy,disp){
    if(i===6){ const a=ixy===null?hl():((ixy+disp)&0xFFFF); wr(a,val); if(sh) wrShFrom(a,sh); return; }
    const n=RN[i]; R[n]=val&255; if(sh&&sh!==S[n]) cp(S[n],sh);
  }

  /* ---- shadow rules for the logic group -------------------------------
     AND : masking. The mask carries no colour, so surviving pixels keep the
           accumulator's colour; cleared pixels lose theirs.
     OR  : compositing. A pixel already lit in A keeps A's colour; a pixel
           newly lit by the operand takes the operand's colour.
     XOR : toggling. Where the operand lights a pixel it supplies the colour;
           elsewhere A's colour stands.
     Shifts/rotates move the shadow bytes with the bits they belong to.
  --------------------------------------------------------------------- */
  function shAnd(res,aOld,opSh){ for(let k=0;k<8;k++) S.a[k] = ((res>>k)&1) ? S.a[k] : 0; }
  function shOr(res,aOld,opSh){
    for(let k=0;k<8;k++){
      if(!((res>>k)&1)) { S.a[k]=0; continue; }
      if((aOld>>k)&1) continue;          // A already lit it — keep A's colour
      S.a[k]=opSh[k];                    // operand lit it — take operand colour
    }
  }
  function shXor(res,aOld,opSh,opVal){
    for(let k=0;k<8;k++){
      if(!((res>>k)&1)){ S.a[k]=0; continue; }
      if((opVal>>k)&1) S.a[k]=opSh[k];
    }
  }

  /* ---- ALU ------------------------------------------------------------ */
  function add8(v){
    const r=R.a+v, rr=r&255;
    R.f=sz53[rr]|((r>255)?FC:0)|(((R.a^v^rr)&FH))|((((R.a^v^0x80)&(v^rr))&0x80)?FPV:0);
    // colour: additions are arithmetic, not pixel motion — keep A's shadow.
    R.a=rr;
  }
  function adc8(v){ const c=R.f&FC; const r=R.a+v+c, rr=r&255;
    R.f=sz53[rr]|((r>255)?FC:0)|(((R.a^v^rr)&FH))|((((R.a^v^0x80)&(v^rr))&0x80)?FPV:0); R.a=rr; }
  function sub8(v){ const r=R.a-v, rr=r&255;
    R.f=sz53[rr]|FN|((r<0)?FC:0)|(((R.a^v^rr)&FH))|((((R.a^v)&(R.a^rr))&0x80)?FPV:0); R.a=rr; }
  function sbc8(v){ const c=R.f&FC; const r=R.a-v-c, rr=r&255;
    R.f=sz53[rr]|FN|((r<0)?FC:0)|(((R.a^v^rr)&FH))|((((R.a^v)&(R.a^rr))&0x80)?FPV:0); R.a=rr; }
  function cp8(v){ const r=R.a-v, rr=r&255;
    R.f=(sz53[rr]&(FS|FZ))|FN|((r<0)?FC:0)|(((R.a^v^rr)&FH))|((((R.a^v)&(R.a^rr))&0x80)?FPV:0)|(v&(F5|F3)); }
  function and8(v,sh){ const old=R.a; R.a&=v; R.f=sz53p[R.a]|FH; shAnd(R.a,old,sh); }
  function or8 (v,sh){ const old=R.a; R.a|=v; R.f=sz53p[R.a];     shOr (R.a,old,sh); }
  function xor8(v,sh){ const old=R.a, ov=v; R.a^=v; R.f=sz53p[R.a]; shXor(R.a,old,sh,ov); }

  function inc8(v,sh){ const r=(v+1)&255;
    R.f=(R.f&FC)|sz53[r]|((r&0x0F)?0:FH)|((r===0x80)?FPV:0); return r; }
  function dec8(v,sh){ const r=(v-1)&255;
    R.f=(R.f&FC)|sz53[r]|FN|(((r&0x0F)===0x0F)?FH:0)|((r===0x7F)?FPV:0); return r; }

  function add16(a,b){ const r=a+b;
    R.f=(R.f&(FS|FZ|FPV))|((r>0xFFFF)?FC:0)|(((a^b^r)>>8)&FH)|((r>>8)&(F5|F3)); return r&0xFFFF; }
  function adc16(a,b){ const c=R.f&FC, r=a+b+c, rr=r&0xFFFF;
    R.f=((rr&0x8000)?FS:0)|(rr?0:FZ)|((r>0xFFFF)?FC:0)|(((a^b^rr)>>8)&FH)
       |((((a^b^0x8000)&(b^rr))&0x8000)?FPV:0)|((rr>>8)&(F5|F3)); return rr; }
  function sbc16(a,b){ const c=R.f&FC, r=a-b-c, rr=r&0xFFFF;
    R.f=((rr&0x8000)?FS:0)|(rr?0:FZ)|FN|((r<0)?FC:0)|(((a^b^rr)>>8)&FH)
       |((((a^b)&(a^rr))&0x8000)?FPV:0)|((rr>>8)&(F5|F3)); return rr; }

  /* ---- rotates / shifts, shadow-aware --------------------------------- */
  function rotShift(op,v,sh){
    let r,c;
    switch(op){
      case 0: c=(v>>7)&1; r=((v<<1)|c)&255; break;                 // RLC
      case 1: c=v&1;      r=((v>>1)|(c<<7))&255; break;            // RRC
      case 2: c=(v>>7)&1; r=((v<<1)|(R.f&FC))&255; break;          // RL
      case 3: c=v&1;      r=((v>>1)|((R.f&FC)<<7))&255; break;     // RR
      case 4: c=(v>>7)&1; r=(v<<1)&255; break;                     // SLA
      case 5: c=v&1;      r=((v>>1)|(v&0x80))&255; break;          // SRA
      case 6: c=(v>>7)&1; r=((v<<1)|1)&255; break;                 // SLL
      case 7: c=v&1;      r=(v>>1)&255; break;                     // SRL
    }
    /* Move the colour with the pixels. The carry flag carries a pixel too:
       a multi-byte scroll (for example, RL (HL) down a column) hands
       each byte's top pixel to the next byte through CF, so its colour has to
       travel with it or colour is destroyed at every byte boundary. */
    cp(tmp2,sh);
    const cIn = carrySh;
    if(op===0||op===2||op===4||op===6){          // left: bit k <- bit k-1
      carrySh = tmp2[7];                          // bit 7 goes out to CF
      for(let k=7;k>=1;k--) sh[k]=tmp2[k-1];
      sh[0]= (op===0) ? tmp2[7]        // RLC: wraps round
           : (op===2) ? cIn            // RL : comes from CF
           : (op===6) ? cIn            // SLL: sets bit 0, inherit CF's colour
           : 0;                        // SLA: shifts in a 0
    }else{                                        // right: bit k <- bit k+1
      carrySh = tmp2[0];                          // bit 0 goes out to CF
      for(let k=0;k<=6;k++) sh[k]=tmp2[k+1];
      sh[7]= (op===1) ? tmp2[0]        // RRC: wraps round
           : (op===3) ? cIn            // RR : comes from CF
           : (op===5) ? tmp2[7]        // SRA: sign bit repeats
           : 0;                        // SRL: shifts in a 0
    }
    for(let k=0;k<8;k++) if(!((r>>k)&1)) sh[k]=0;
    R.f=sz53p[r]|(c?FC:0);
    return r;
  }

  /* ---- block ops ------------------------------------------------------ */
  function ldi(dir){
    const src=hl(), dst=de();
    const v=rd(src); rdShTo(src,tmp);
    wr(dst,v); wrShFrom(dst,tmp);
    sethl((src+dir)&0xFFFF); setde((dst+dir)&0xFFFF);
    setbc((bc()-1)&0xFFFF);
    const n=(v+R.a)&255;
    R.f=(R.f&(FS|FZ|FC))|((n&0x02)?F5:0)|((n&0x08)?F3:0)|(bc()?FPV:0);
  }

  /* ---- interrupts ----------------------------------------------------- */
  function interrupt(){
    if(!R.iff1) return 0;
    // Leaving HALT: PC already advanced past the $76 when it was fetched, so
    // it must NOT be bumped again — doing so skips the instruction after HALT.
    if(R.halt){ R.halt=0; }
    R.iff1=R.iff2=0;
    R.r=(R.r+1)&0x7F|(R.r&0x80);
    if(R.im===2){
      const vec=((R.i<<8)|0xFF)&0xFFFF;
      push(R.pc);
      R.pc = rd(vec) | (rd((vec+1)&0xFFFF)<<8);
      return 19;
    }
    push(R.pc); R.pc=0x38; return 13;
  }

  /* ---- main step ------------------------------------------------------ */
  function step(){
    if(R.halt){ tstates+=4; R.r=((R.r+1)&0x7F)|(R.r&0x80); return 4; }
    const t0=tstates;
    R.r=((R.r+1)&0x7F)|(R.r&0x80);
    exec(fetch(),null);
    return tstates-t0;
  }

  function exec(op,ixy){
    const disp = ixy!==null ? 0 : 0;
    tstates+=4;
    const x=op>>6, y=(op>>3)&7, z=op&7;

    if(op===0xDD){ tstates-=4; R.r=((R.r+1)&0x7F)|(R.r&0x80); return execIXY('ix'); }
    if(op===0xFD){ tstates-=4; R.r=((R.r+1)&0x7F)|(R.r&0x80); return execIXY('iy'); }
    if(op===0xCB){ R.r=((R.r+1)&0x7F)|(R.r&0x80); return execCB(null,0); }
    if(op===0xED){ R.r=((R.r+1)&0x7F)|(R.r&0x80); return execED(); }

    switch(x){
      case 0: return x0(y,z,op);
      case 1:
        if(op===0x76){ R.halt=1; return; }               // HALT
        { const s=getR(z,null,0); setR(y,s.v,s.sh,null,0); if(z===6||y===6) tstates+=3; }
        return;
      case 2: {
        const s=getR(z,null,0); if(z===6) tstates+=3;
        switch(y){
          case 0: add8(s.v); break;  case 1: adc8(s.v); break;
          case 2: sub8(s.v); break;  case 3: sbc8(s.v); break;
          case 4: and8(s.v,s.sh); break; case 5: xor8(s.v,s.sh); break;
          case 6: or8(s.v,s.sh); break;  case 7: cp8(s.v); break;
        } return;
      }
      case 3: return x3(y,z,op);
    }
  }

  const CC=[()=>!(R.f&FZ),()=>!!(R.f&FZ),()=>!(R.f&FC),()=>!!(R.f&FC),
            ()=>!(R.f&FPV),()=>!!(R.f&FPV),()=>!(R.f&FS),()=>!!(R.f&FS)];

  function x0(y,z,op){
    switch(z){
      case 0:
        if(y===0) return;                                     // NOP
        if(y===1){ // EX AF,AF'
          let t=R.a;R.a=R.a_;R.a_=t; t=R.f;R.f=R.f_;R.f_=t;
          cp(tmp,S.a); cp(S.a,S_.a); cp(S_.a,tmp); return; }
        if(y===2){ // DJNZ d
          const d=(fetch()<<24)>>24; R.b=(R.b-1)&255; tstates+=1;
          if(R.b){ R.pc=(R.pc+d)&0xFFFF; tstates+=5; } return; }
        if(y===3){ const d=(fetch()<<24)>>24; R.pc=(R.pc+d)&0xFFFF; tstates+=8; return; }
        { const d=(fetch()<<24)>>24; if(CC[y-4]()){ R.pc=(R.pc+d)&0xFFFF; tstates+=5; } return; }
      case 1:
        if(y&1){ const p=y>>1; const v=[bc(),de(),hl(),R.sp][p];
                 sethlpair(2,add16(hl(),v)); tstates+=7; return; }
        { const v=fetch16(); sethlpair(y>>1,v); tstates+=6; return; }
      case 2: return x0z2(y);
      case 3: {
        const p=y>>1, cur=[bc(),de(),hl(),R.sp][p];
        const nv=((y&1)?cur-1:cur+1)&0xFFFF; sethlpair(p,nv); tstates+=2; return;
      }
      case 4: { const s=getR(y,null,0); const r=inc8(s.v,s.sh);
                setR(y,r,s.sh,null,0); if(y===6) tstates+=7; return; }
      case 5: { const s=getR(y,null,0); const r=dec8(s.v,s.sh);
                setR(y,r,s.sh,null,0); if(y===6) tstates+=7; return; }
      case 6: { const n=immFetch(tmp); setR(y,n,tmp,null,0); tstates+=(y===6?6:3); return; }
      case 7: return x0z7(y);
    }
  }
  function sethlpair(p,v){
    if(p===0) setbc(v); else if(p===1) setde(v); else if(p===2) sethl(v); else R.sp=v;
  }
  function x0z2(y){
    switch(y){
      case 0: wr(bc(),R.a); wrShFrom(bc(),S.a); tstates+=3; return;
      case 1: R.a=rd(bc()); rdShTo(bc(),tmp); cp(S.a,tmp); tstates+=3; return;
      case 2: wr(de(),R.a); wrShFrom(de(),S.a); tstates+=3; return;
      case 3: R.a=rd(de()); rdShTo(de(),tmp); cp(S.a,tmp); tstates+=3; return;
      case 4: { const a=fetch16(); wr(a,R.l); wrShFrom(a,S.l);
                wr(a+1,R.h); wrShFrom(a+1,S.h); tstates+=12; return; }
      case 5: { const a=fetch16(); R.l=rd(a); rdShTo(a,tmp); cp(S.l,tmp);
                R.h=rd(a+1); rdShTo(a+1,tmp); cp(S.h,tmp); tstates+=12; return; }
      case 6: { const a=fetch16(); wr(a,R.a); wrShFrom(a,S.a); tstates+=9; return; }
      case 7: { const a=fetch16(); R.a=rd(a); rdShTo(a,tmp); cp(S.a,tmp); tstates+=9; return; }
    }
  }
  function x0z7(y){
    switch(y){
      case 0: R.a=rotShift(0,R.a,S.a); R.f=(R.f&~(FS|FZ|FPV))|(R.f&FC)|(R.a&(F5|F3)); return; // RLCA
      case 1: R.a=rotShift(1,R.a,S.a); R.f=(R.f&~(FS|FZ|FPV))|(R.f&FC)|(R.a&(F5|F3)); return; // RRCA
      case 2: R.a=rotShift(2,R.a,S.a); R.f=(R.f&~(FS|FZ|FPV))|(R.f&FC)|(R.a&(F5|F3)); return; // RLA
      case 3: R.a=rotShift(3,R.a,S.a); R.f=(R.f&~(FS|FZ|FPV))|(R.f&FC)|(R.a&(F5|F3)); return; // RRA
      case 4: { // DAA
        let c=R.f&FC, add=0, a=R.a;
        if((R.f&FH)||((a&0x0F)>9)) add|=6;
        if(c||a>0x99) { add|=0x60; c=FC; }
        if(R.f&FN){ const r=(a-add)&255; R.f=sz53p[r]|FN|c|(((a^r)&FH)); R.a=r; }
        else       { const r=(a+add)&255; R.f=sz53p[r]|c|(((a^r)&FH)); R.a=r; }
        return; }
      case 5: R.a^=255; R.f=(R.f&(FS|FZ|FPV|FC))|FH|FN|(R.a&(F5|F3));
              for(let k=0;k<8;k++) if(!((R.a>>k)&1)) S.a[k]=0; return;   // CPL
      case 6: R.f=(R.f&(FS|FZ|FPV))|FC|(R.a&(F5|F3)); return;            // SCF
      case 7: R.f=(R.f&(FS|FZ|FPV))|((R.f&FC)?FH:0)|((R.f&FC)?0:FC)|(R.a&(F5|F3)); return; // CCF
    }
  }
  function x3(y,z,op){
    switch(z){
      case 0: if(CC[y]()){ R.pc=pop(); tstates+=7; } else tstates+=1; return;
      case 1:
        if(y&1){
          switch(y>>1){
            case 0: R.pc=pop(); tstates+=6; return;                       // RET
            case 1: { // EXX
              let t;
              t=R.b;R.b=R.b_;R.b_=t; t=R.c;R.c=R.c_;R.c_=t;
              t=R.d;R.d=R.d_;R.d_=t; t=R.e;R.e=R.e_;R.e_=t;
              t=R.h;R.h=R.h_;R.h_=t; t=R.l;R.l=R.l_;R.l_=t;
              for(const r of ['b','c','d','e','h','l']){ cp(tmp,S[r]); cp(S[r],S_[r]); cp(S_[r],tmp); }
              return; }
            case 2: R.pc=hl(); return;                                     // JP (HL)
            case 3: R.sp=hl(); tstates+=2; return;                         // LD SP,HL
          }
        }
        { const p=y>>1; tstates+=6;
          if(p===3){ const v=pop(S.a,null); R.a=v>>8; R.f=v&255; }
          else {
            const HI=['b','d','h'][p], LO=['c','e','l'][p];
            const v=pop(S[HI], S[LO]); sethlpair(p,v);
          }
          return; }
      case 2: { const a=fetch16(); if(CC[y]()) R.pc=a; tstates+=6; return; }
      case 3: return x3z3(y,op);
      case 4: { const a=fetch16(); tstates+=6; if(CC[y]()){ push(R.pc); R.pc=a; tstates+=7; } return; }
      case 5:
        if(y&1){ if((y>>1)===0){ const a=fetch16(); push(R.pc); R.pc=a; tstates+=13; return; } return; }
        { const p=y>>1; tstates+=7;
          if(p===3){ push((R.a<<8)|R.f, S.a, null); }
          else {
            const HI=['b','d','h'][p], LO=['c','e','l'][p];
            push([bc(),de(),hl()][p], S[HI], S[LO]);
          }
          return; }
      case 6: { const n=fetch(); zero(tmp); tstates+=3;
        switch(y){
          case 0: add8(n); break; case 1: adc8(n); break;
          case 2: sub8(n); break; case 3: sbc8(n); break;
          case 4: and8(n,tmp); break; case 5: xor8(n,tmp); break;
          case 6: or8(n,tmp); break;  case 7: cp8(n); break;
        } return; }
      case 7: push(R.pc); R.pc=y*8; tstates+=7; return;                    // RST
    }
  }
  function x3z3(y,op){
    switch(y){
      case 0: R.pc=fetch16(); tstates+=6; return;                          // JP nn
      case 2: { const p=fetch(); bus.out(p|(R.a<<8),R.a); tstates+=7; return; }   // OUT (n),A
      case 3: { const p=fetch(); R.a=bus.in(p|(R.a<<8)); zero(S.a); tstates+=7; return; } // IN A,(n)
      case 4: { const v=rd(R.sp)|(rd(R.sp+1)<<8); const h=hl();
                wr(R.sp,h&255); wr(R.sp+1,h>>8); sethl(v); tstates+=15; return; } // EX (SP),HL
      case 5: { const t=de(); setde(hl()); sethl(t);
                for(const [x1,x2] of [['d','h'],['e','l']]){ cp(tmp,S[x1]); cp(S[x1],S[x2]); cp(S[x2],tmp); }
                return; }                                                   // EX DE,HL
      case 6: R.iff1=R.iff2=0; return;                                      // DI
      case 7: R.iff1=R.iff2=1; return;                                      // EI
    }
  }

  function execCB(ixy,disp){
    const op=fetch(); tstates+=4;
    const x=op>>6, y=(op>>3)&7, z=op&7;
    const s=getR(z,ixy,disp);
    if(x===0){ const r=rotShift(y,s.v,s.sh); setR(z,r,s.sh,ixy,disp); if(z===6) tstates+=7; return; }
    if(x===1){ const b=s.v&(1<<y);
      R.f=(R.f&FC)|FH|(b?0:(FZ|FPV))|((y===7&&b)?FS:0)|(z===6?0:(s.v&(F5|F3)));
      if(z===6) tstates+=4; return; }
    if(x===2){ const r=s.v&~(1<<y); s.sh[y]=0; setR(z,r,s.sh,ixy,disp); if(z===6) tstates+=7; return; }
    { const r=s.v|(1<<y); setR(z,r,s.sh,ixy,disp); if(z===6) tstates+=7; return; }
  }

  function execED(){
    const op=fetch(); tstates+=4;
    const x=op>>6, y=(op>>3)&7, z=op&7;
    if(x===1){
      switch(z){
        case 0: { const v=bus.in(bc()); if(y!==6){ R[RN[y]]=v; zero(S[RN[y]]); }
                  R.f=(R.f&FC)|sz53p[v]; tstates+=8; return; }
        case 1: { const v=(y===6)?0:R[RN[y]]; bus.out(bc(),v); tstates+=8; return; }
        case 2: { const p=y>>1, v=[bc(),de(),hl(),R.sp][p];
                  sethlpair(2,(y&1)?adc16(hl(),v):sbc16(hl(),v)); tstates+=7; return; }
        case 3: { const a=fetch16(), p=y>>1;
                  if(y&1){ const v=rd(a)|(rd(a+1)<<8); sethlpair(p,v); }
                  else { const v=[bc(),de(),hl(),R.sp][p]; wr(a,v&255); wr(a+1,v>>8); }
                  tstates+=12; return; }
        case 4: { const v=R.a; R.a=0; sub8(v); return; }                    // NEG
        case 5: R.iff1=R.iff2; R.pc=pop(); tstates+=6; return;              // RETN/RETI
        case 6: R.im=[0,0,1,2,0,0,1,2][y]; return;
        case 7:
          if(y===0){ R.i=R.a; cp(S.i,S.a); tstates+=1; return; }            // LD I,A
          if(y===1){ tstates+=1; return; }                                  // LD R,A
          if(y===2){ R.a=R.i; cp(S.a,S.i); R.f=(R.f&FC)|sz53[R.a]|(R.iff2?FPV:0); tstates+=1; return; }
          if(y===3){ R.a=R.r; zero(S.a); R.f=(R.f&FC)|sz53[R.a]|(R.iff2?FPV:0); tstates+=1; return; }
          if(y===4){ // RRD
            const v=rd(hl()); const na=(R.a&0xF0)|(v&0x0F);
            wr(hl(),((v>>4)|(R.a<<4))&255); R.a=na; R.f=(R.f&FC)|sz53p[R.a]; tstates+=10; return; }
          if(y===5){ // RLD
            const v=rd(hl()); const na=(R.a&0xF0)|(v>>4);
            wr(hl(),((v<<4)|(R.a&0x0F))&255); R.a=na; R.f=(R.f&FC)|sz53p[R.a]; tstates+=10; return; }
          return;
      }
    }
    if(x===2 && z<=3 && y>=4){
      const dir=(y&1)?-1:1;
      switch(z){
        case 0: ldi(dir); tstates+=8;
                if(y>=6 && bc()){ R.pc=(R.pc-2)&0xFFFF; tstates+=5; } return;   // LDIR/LDDR
        case 1: { const v=rd(hl()); const r=(R.a-v)&255;
                  sethl((hl()+dir)&0xFFFF); setbc((bc()-1)&0xFFFF);
                  R.f=(R.f&FC)|FN|sz53[r]|(bc()?FPV:0); tstates+=8;
                  if(y>=6 && bc() && r) { R.pc=(R.pc-2)&0xFFFF; tstates+=5; } return; }  // CPIR
        case 2: { const v=bus.in(bc()); wr(hl(),v); zero(tmp); wrShFrom(hl(),tmp);
                  sethl((hl()+dir)&0xFFFF); R.b=(R.b-1)&255;
                  R.f=sz53[R.b]|FN; tstates+=8;
                  if(y>=6 && R.b){ R.pc=(R.pc-2)&0xFFFF; tstates+=5; } return; }
        case 3: { const v=rd(hl()); R.b=(R.b-1)&255; bus.out(bc(),v);
                  sethl((hl()+dir)&0xFFFF); R.f=sz53[R.b]|FN; tstates+=8;
                  if(y>=6 && R.b){ R.pc=(R.pc-2)&0xFFFF; tstates+=5; } return; }
      }
    }
    // undocumented / NOP
  }

  /* ---- DD / FD prefixed decode ----------------------------------------
     Under a DD/FD prefix the Z80 substitutes IX/IY for HL, (IX+d)/(IY+d)
     for (HL), and the undocumented IXh/IXl halves for H/L. Every other
     opcode behaves exactly as if the prefix were absent. Games lean on the
     (IX+d) forms for object structures, so this has to be complete.
  --------------------------------------------------------------------- */
  const IXH={ix:'ixh',iy:'iyh'}, IXL={ix:'ixl',iy:'iyl'};
  for(const n of ['ixh','ixl','iyh','iyl']) S[n]=new Uint8Array(8);
  const getHi=w=>(R[w]>>8)&255, getLo=w=>R[w]&255;
  const setHi=(w,v)=>{ R[w]=((v&255)<<8)|(R[w]&255); };
  const setLo=(w,v)=>{ R[w]=(R[w]&0xFF00)|(v&255); };

  // Read operand i under prefix w. i===6 means (IXY+d) and consumes nothing
  // here — the caller must have fetched d already.
  function pget(i,w,d){
    if(i===6){ const a=(R[w]+d)&0xFFFF; rdShTo(a,tmp); return {v:rd(a),sh:tmp,addr:a}; }
    if(i===4) return {v:getHi(w),sh:S[IXH[w]],addr:-1};
    if(i===5) return {v:getLo(w),sh:S[IXL[w]],addr:-1};
    const n=RN[i]; return {v:R[n],sh:S[n],addr:-1};
  }
  function pset(i,w,d,val,sh){
    if(i===6){ const a=(R[w]+d)&0xFFFF; wr(a,val); if(sh) wrShFrom(a,sh); return; }
    if(i===4){ setHi(w,val); if(sh&&sh!==S[IXH[w]]) cp(S[IXH[w]],sh); return; }
    if(i===5){ setLo(w,val); if(sh&&sh!==S[IXL[w]]) cp(S[IXL[w]],sh); return; }
    const n=RN[i]; R[n]=val&255; if(sh&&sh!==S[n]) cp(S[n],sh);
  }
  const usesDisp=(x,y,z)=>(x===1&&(y===6||z===6))||(x===2&&z===6)||
                          (x===0&&z===6&&y===6)||(x===0&&(z===4||z===5)&&y===6);

  function execIXY(w){
    const op=fetch(); tstates+=4;
    if(op===0xDD||op===0xFD||op===0xED){    // a second prefix cancels this one
      R.r=((R.r+1)&0x7F)|(R.r&0x80);
      return op===0xED ? execED() : execIXY(op===0xDD?'ix':'iy');
    }
    if(op===0xCB){ const d=(fetch()<<24)>>24; return execCBIXY(w,d); }

    const x=op>>6, y=(op>>3)&7, z=op&7;

    // 16-bit forms that address IX/IY as a pair
    switch(op){
      case 0x21: R[w]=fetch16(); tstates+=6; return;
      case 0x22: { const a=fetch16(); wr(a,R[w]&255); wr(a+1,R[w]>>8); tstates+=12; return; }
      case 0x2A: { const a=fetch16(); R[w]=rd(a)|(rd(a+1)<<8); tstates+=12; return; }
      case 0x23: R[w]=(R[w]+1)&0xFFFF; tstates+=2; return;
      case 0x2B: R[w]=(R[w]-1)&0xFFFF; tstates+=2; return;
      case 0xE5: push(R[w], S[IXH[w]], S[IXL[w]]); tstates+=7; return;
      case 0xE1: R[w]=pop(S[IXH[w]], S[IXL[w]]); tstates+=6; return;
      case 0xE9: R.pc=R[w]; return;
      case 0xF9: R.sp=R[w]; tstates+=2; return;
      case 0xE3: { const v=rd(R.sp)|(rd(R.sp+1)<<8); const t=R[w];
                   wr(R.sp,t&255); wr(R.sp+1,t>>8); R[w]=v; tstates+=15; return; }
      case 0x09: case 0x19: case 0x29: case 0x39: {
        const p=(op>>4)&3, v=[bc(),de(),R[w],R.sp][p];
        R[w]=add16(R[w],v); tstates+=7; return; }
      case 0x34: case 0x35: {                       // INC/DEC (IXY+d)
        const d=(fetch()<<24)>>24, a=(R[w]+d)&0xFFFF;
        const v=rd(a); rdShTo(a,tmp);
        const r=(op===0x34)?inc8(v,tmp):dec8(v,tmp);
        wr(a,r); wrShFrom(a,tmp); tstates+=15; return; }
      case 0x36: {                                   // LD (IXY+d),n
        const d=(fetch()<<24)>>24, n=fetch(), a=(R[w]+d)&0xFFFF;
        wr(a,n); zero(tmp); wrShFrom(a,tmp); tstates+=11; return; }
    }

    let d=0;
    if(usesDisp(x,y,z)) d=(fetch()<<24)>>24;

    if(x===1){                                       // LD r,r'
      if(op===0x76){ R.halt=1; return; }
      // (IXY+d) on either side means the OTHER side is a plain register,
      // never IXh/IXl — that is the documented quirk.
      if(z===6){ const s=pget(6,w,d); setR(y,s.v,s.sh,null,0); tstates+=11; return; }
      if(y===6){ const s=getR(z,null,0); pset(6,w,d,s.v,s.sh); tstates+=11; return; }
      const s=pget(z,w,0); pset(y,w,0,s.v,s.sh); return;
    }
    if(x===2){                                       // ALU A,r
      const s=pget(z,w,d); if(z===6) tstates+=11;
      switch(y){
        case 0: add8(s.v); break; case 1: adc8(s.v); break;
        case 2: sub8(s.v); break; case 3: sbc8(s.v); break;
        case 4: and8(s.v,s.sh); break; case 5: xor8(s.v,s.sh); break;
        case 6: or8(s.v,s.sh); break;  case 7: cp8(s.v); break;
      } return;
    }
    if(x===0){
      if(z===4){ const s=pget(y,w,d); pset(y,w,d,inc8(s.v,s.sh),s.sh); return; }
      if(z===5){ const s=pget(y,w,d); pset(y,w,d,dec8(s.v,s.sh),s.sh); return; }
      if(z===6){ const n=fetch(); zero(tmp); pset(y,w,d,n,tmp); tstates+=3; return; }
    }
    exec(op,null);                                   // unaffected by the prefix
  }

  // DDCB/FDCB: operate on (IXY+d), and also copy the result into a register
  // unless z===6 (the undocumented but widely relied-on behaviour).
  function execCBIXY(w,d){
    const op=fetch(); tstates+=4;
    const x=op>>6, y=(op>>3)&7, z=op&7;
    const a=(R[w]+d)&0xFFFF;
    const v=rd(a); rdShTo(a,tmp);
    if(x===1){                                        // BIT
      const b=v&(1<<y);
      R.f=(R.f&FC)|FH|(b?0:(FZ|FPV))|((y===7&&b)?FS:0)|((a>>8)&(F5|F3));
      tstates+=12; return;
    }
    let r;
    if(x===0) r=rotShift(y,v,tmp);
    else if(x===2){ r=v&~(1<<y); tmp[y]=0; }
    else r=v|(1<<y);
    wr(a,r); wrShFrom(a,tmp);
    if(z!==6) setR(z,r,tmp,null,0);
    tstates+=15;
  }

  return {
    R, S, S_,
    step, interrupt,
    get tstates(){ return tstates; },
    set tstates(v){ tstates=v; },
    reset(){ R.pc=0;R.i=0;R.r=0;R.iff1=R.iff2=0;R.im=0;R.halt=0;R.sp=0xFFFF; }
  };
}

if(typeof module!=='undefined') module.exports={makeZ80};
