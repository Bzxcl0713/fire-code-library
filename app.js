/* ============ 消防规范库 · 前端交互 ============ */
(function(){
  'use strict';

  // 发布平台的分享码：在线访问时所有数据请求需携带，本地访问自动忽略
  var SHARECODE = (function(){
    var m = /[?&]sharecode=([^&]+)/.exec(location.search || '');
    return m ? '?sharecode=' + m[1] : '';
  })();

  var STANDARDS = [];
  var CACHE = {};            // listId -> chapters[]
  var IDX = null;            // 全文检索索引 {meta, buf}
  var IDX_LOADING = null;
  var SIM_CACHE = {};
  var CAT_ICON = {'国家标准':'国','消防行业标准':'消','工程建设通用规范':'通','管理规定与文件':'文','档案行业标准':'档','其他规范':'规'};
  var CAT_DESC = {
    '国家标准':'由国家标准化主管部门发布，涵盖消防设计、施工、验收等领域',
    '消防行业标准':'消防救援领域行业标准（XF 系列）及产品规范',
    '工程建设通用规范':'强制性工程建设规范，全文强制、必须严格执行',
    '管理规定与文件':'部委及消防救援机构发布的管理规定、通知与文件',
    '档案行业标准':'档案行业相关防火设计规范',
    '其他规范':'地方标准、团体标准及其他技术文件'
  };

  var app = document.getElementById('app');
  var loading = document.getElementById('loading');

  function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];}); }

  /* ================= 全文检索索引 ================= */
  var _te = (typeof TextEncoder!=='undefined') ? new TextEncoder() : null;
  function fnv32(str){
    var bytes = _te ? _te.encode(str) : unescape(encodeURIComponent(str)).split('').map(function(c){return c.charCodeAt(0);});
    var h = 2166136261;
    for(var i=0;i<bytes.length;i++){ h ^= bytes[i]; h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  }
  // 与构建脚本一致：只保留中文与 a-z0-9，取相邻二元组
  function queryHashes(q){
    var s = String(q||'').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g,'');
    var out=[];
    for(var i=0;i<s.length-1;i++) out.push(fnv32(s.slice(i,i+2)));
    if(s.length===1) out.push(fnv32(s));
    // 单字查询：二元组索引无法命中，交给标题/正文匹配兜底
    return out;
  }
  function loadIndex(cb){
    if(IDX){ cb(IDX); return; }
    if(IDX_LOADING){ IDX_LOADING.push(cb); return; }
    IDX_LOADING=[cb];
    Promise.all([
      fetch('data/search/index.json'+SHARECODE).then(function(r){return r.json();}),
      fetch('data/search/index.bin'+SHARECODE).then(function(r){return r.arrayBuffer();})
    ]).then(function(res){
      IDX={meta:res[0], buf:res[1]};
      var list=IDX_LOADING; IDX_LOADING=null;
      list.forEach(function(f){f(IDX);});
    }).catch(function(){
      var list=IDX_LOADING; IDX_LOADING=null;
      list.forEach(function(f){f(null);});
    });
  }
  // 解码某规范的 hash 集合（delta-varint），返回 Set
  function decodeSet(id){
    if(!IDX) return null;
    var off=IDX.meta.offsets[String(id)];
    if(!off) return null;
    var u=new Uint8Array(IDX.buf, off[0], off[1]);
    var set=new Set(), prev=0, i=0;
    while(i<u.length){
      var n=0, mult=1, b;
      do{ b=u[i++]; n += (b & 0x7f)*mult; mult *= 128; }while(b & 0x80 && i<u.length);
      prev = (prev + n) >>> 0;
      set.add(prev);
    }
    return set;
  }
  // 计算某词在规范中的二元组覆盖率 {hit, total, ratio}
  // 覆盖率阈值：至少命中 2 个二元组，或命中比例 >= 60%
  function coverOf(set, hashes){
    var total=hashes.length;
    if(!total) return {hit:0,total:0,ratio:0,ok:false};
    var hit=0;
    for(var i=0;i<total;i++) if(set.has(hashes[i])) hit++;
    var ratio=hit/total;
    // 单词二元组：必须命中；多二元组：命中>=2 且 (比例>=0.6 或 命中>=3)
    var ok = total===1 ? (hit===1) : (hit>=2 && (ratio>=0.6 || hit>=3));
    return {hit:hit,total:total,ratio:ratio,ok:ok};
  }
  // 多关键词检索：terms = [{q, hashes}]；mode = and / or
  // 返回 {id, score, covs:[每个词的覆盖率]}，score 含覆盖率加权
  function indexSearch(terms, mode){
    if(!IDX || !terms.length) return [];
    var out=[];
    STANDARDS.forEach(function(s){
      var set=decodeSet(s.id);
      if(!set || !set.size) return;
      var hitTerms=0, covs=[], ratioSum=0;
      for(var t=0;t<terms.length;t++){
        var cov=coverOf(set, terms[t].hashes);
        covs.push(cov);
        if(cov.ok){ hitTerms++; ratioSum+=cov.ratio; }
      }
      if(mode==='and' && hitTerms<terms.length) return;
      if(mode==='or' && hitTerms===0) return;
      var score=hitTerms*10 + Math.round(ratioSum*10);
      out.push({id:s.id, score:score, covs:covs});
    });
    return out;
  }
  function makeTerms(q){
    return String(q||'').split(/[\s,，、;；]+/).filter(function(x){return x.trim();})
      .map(function(x){ return {q:x.trim(), hashes:queryHashes(x.trim())}; });
  }
  // 在原文中抽取命中片段（带高亮）
  function extractSnippets(chapters, terms, max){
    var keys=terms.map(function(t){return t.q;});
    var out=[];
    for(var ci=0;ci<chapters.length && out.length<(max||3);ci++){
      var ch=chapters[ci];
      var text=ch.text||'';
      var lower=text.toLowerCase();
      var pos=-1, matched='';
      for(var k=0;k<keys.length;k++){
        // 完整词命中优先，其次尝试各关键词的 2 字子片段（容忍长词被打断）
        var key=keys[k], idx=lower.indexOf(key.toLowerCase());
        if(idx<0 && key.length>2){
          for(var g=0;g<key.length-1;g++){
            var sub=key.slice(g,g+2).toLowerCase();
            var si=lower.indexOf(sub);
            if(si>=0 && (idx<0 || si<idx)){ idx=si; }
          }
        }
        if(idx>=0 && (pos<0 || idx<pos)){ pos=idx; matched=(idx===lower.indexOf(key.toLowerCase())?key:key.slice(0,2)); }
      }
      if(pos<0) continue;
      var start=Math.max(0,pos-70), end=Math.min(text.length,pos+matched.length+110);
      var frag=(start>0?'…':'')+text.slice(start,end).replace(/\n/g,' ')+(end<text.length?'…':'');
      out.push({ch:ci, title:ch.title||'', text:frag, key:matched});
    }
    return out;
  }
  function hl(text, keys){
    var raw=String(text==null?'':text);
    var low=raw.toLowerCase();
    var use=[];
    keys.forEach(function(k){
      if(!k) return;
      use.push(String(k).toLowerCase());
      // 长词补充其 2 字子片段，保证部分命中也能高亮
      if(k.length>2) for(var i=0;i<k.length-1;i++) use.push(k.slice(i,i+2).toLowerCase());
    });
    // 收集所有匹配区间 [start,end)
    var marks=[];
    use.forEach(function(k){
      if(!k) return;
      var from=0, idx;
      while((idx=low.indexOf(k,from))>=0){ marks.push([idx,idx+k.length]); from=idx+k.length; }
    });
    if(!marks.length) return esc(raw);
    // 合并重叠区间
    marks.sort(function(a,b){return a[0]-b[0]||b[1]-a[1];});
    var merged=[], cur=marks[0];
    for(var i=1;i<marks.length;i++){
      if(marks[i][0]<=cur[1]) cur[1]=Math.max(cur[1],marks[i][1]);
      else { merged.push(cur); cur=marks[i]; }
    }
    merged.push(cur);
    // 一次性重建，避免嵌套 <mark>
    var out='', pos=0;
    merged.forEach(function(m){
      out+=esc(raw.slice(pos,m[0]));
      out+='<mark>'+esc(raw.slice(m[0],m[1]))+'</mark>';
      pos=m[1];
    });
    out+=esc(raw.slice(pos));
    return out;
  }

  function parseHash(){
    var h = location.hash.replace(/^#\/?/, '');
    var parts = h.split('?');
    var path = parts[0] || 'home';
    var q = {};
    (parts[1]||'').split('&').forEach(function(kv){
      if(!kv) return;
      var p = kv.split('='); q[decodeURIComponent(p[0])] = decodeURIComponent((p[1]||'').replace(/\+/g,' '));
    });
    return {path:path, q:q};
  }

  function navigate(hash){ location.hash = hash; }

  function setNav(active){
    document.querySelectorAll('.main-nav a').forEach(function(a){
      a.classList.toggle('on', a.getAttribute('data-nav')===active);
    });
  }

  function codeClass(code){
    var c=(code||'').toUpperCase();
    if(c.indexOf('GB')===0) return 'gb';
    if(c.indexOf('XF')===0 || c.indexOf('GA')===0) return 'xf';
    return '';
  }

  /* ---------- 视图：首页 ---------- */
  function viewHome(){
    setNav('home');
    var cats = {};
    STANDARDS.forEach(function(s){ cats[s.category]=(cats[s.category]||0)+1; });
    // 按数量排序
    var catArr = Object.keys(cats).map(function(k){return {name:k,n:cats[k]};}).sort(function(a,b){return b.n-a.n;});
    var latest = STANDARDS.slice().sort(function(a,b){ return (b.id-a.id); }).slice(0,8);
    var hot = STANDARDS.filter(function(s){ return /通用规范|GB50016|GB55036|自动喷水|消防给水/.test(s.title); }).slice(0,8);

    var catCards = catArr.map(function(c){
      return '<div class="cat-card" data-cat="'+esc(c.name)+'">'+
        '<div class="cc-top"><span class="cc-icon">'+esc(CAT_ICON[c.name]||'规')+'</span>'+
        '<span class="cc-num">'+c.n+'<small>部</small></span></div>'+
        '<h3>'+esc(c.name)+'</h3><p>'+esc(CAT_DESC[c.name]||'相关消防技术规范汇编')+'</p></div>';
    }).join('');

    app.innerHTML =
      '<section class="section">'+
        '<div class="section-head"><div class="section-title"><span class="bar"></span><div><h2>规范分类</h2><p>按标准性质浏览全部规范</p></div></div>'+
        '<div class="section-more"><a href="#/categories">查看全部分类 →</a></div></div>'+
        '<div class="cat-grid">'+catCards+'</div>'+
      '</section>'+
      '<section class="section">'+
        '<div class="section-head"><div class="section-title"><span class="bar"></span><div><h2>最近收录</h2><p>最新加入与更新的规范标准</p></div></div>'+
        '<div class="section-more"><a href="#/library">进入规范大全 →</a></div></div>'+
        '<div class="std-list">'+hotRows(latest)+'</div>'+
      '</section>'+
      '<section class="section">'+
        '<div class="section-head"><div class="section-title"><span class="bar"></span><div><h2>高频查阅</h2><p>工程实践中常用的核心规范</p></div></div></div>'+
        '<div class="std-list">'+hotRows(hot)+'</div>'+
      '</section>';

    app.querySelectorAll('.cat-card').forEach(function(el){
      el.addEventListener('click',function(){ navigate('#/library?cat='+encodeURIComponent(el.getAttribute('data-cat'))); });
    });
    bindRows();
  }

  function hotRows(list){
    if(!list.length) return '<div class="empty">暂无数据</div>';
    return list.map(function(s){
      return '<div class="std-row" data-id="'+s.id+'">'+
        '<span class="std-code '+codeClass(s.code)+'">'+(s.code?esc(s.code):'—')+'</span>'+
        '<div class="std-main"><div class="t">'+esc(s.title)+'</div>'+
        '<div class="m"><span>'+esc(s.category)+'</span>'+(s.year?'<span>'+esc(s.year)+' 版</span>':'')+'</div></div>'+
        '<span class="std-ch">'+s.chapters.length+' 节</span><span class="std-arrow">›</span></div>';
    }).join('');
  }

  function bindRows(){
    app.querySelectorAll('.std-row').forEach(function(row){
      row.addEventListener('click',function(){ navigate('#/standard/'+row.getAttribute('data-id')); });
    });
  }

  /* ---------- 视图：规范大全/搜索结果/分类 ---------- */
  function viewLibrary(query, cat){
    setNav(query?'home':'library');
    var list = STANDARDS;
    var title = '规范大全', sub='全部收录的消防技术规范，可按名称、编号检索';
    if(cat){ list = list.filter(function(s){return s.category===cat;}); title=cat; sub='共 '+list.length+' 部规范'; }
    if(query){
      var kw = query.toLowerCase().trim();
      list = list.filter(function(s){
        return s.title.toLowerCase().indexOf(kw)>=0 || (s.code||'').toLowerCase().indexOf(kw)>=0 || s.category.toLowerCase().indexOf(kw)>=0;
      });
      title = '搜索结果'; sub = '关键词「'+query+'」共找到 '+list.length+' 部规范';
      setNav('home');
    }
    var cats = {};
    STANDARDS.forEach(function(s){ cats[s.category]=(cats[s.category]||0)+1; });
    var opts = '<option value="">全部分类</option>'+Object.keys(cats).sort().map(function(c){
      return '<option value="'+esc(c)+'"'+(c===cat?' selected':'')+'>'+esc(c)+'（'+cats[c]+'）</option>';
    }).join('');

    app.innerHTML =
      '<section class="section">'+
        '<div class="section-head"><div class="section-title"><span class="bar"></span><div><h2>'+esc(title)+'</h2><p>'+esc(sub)+'</p></div></div></div>'+
        '<div class="filter-bar">'+
          '<input type="text" id="fltInput" placeholder="输入规范名称或编号筛选…" value="'+esc(query||'')+'">'+
          '<select id="fltCat">'+opts+'</select>'+
          '<span class="count" id="fltCount"></span>'+
        '</div>'+
        '<div class="std-list" id="fltList"></div>'+
        '<div class="pager" id="pager"></div>'+
      '</section>';

    var PAGE=30, cur=1;
    function render(){
      var q=(document.getElementById('fltInput').value||'').toLowerCase().trim();
      var c=document.getElementById('fltCat').value;
      var flt=STANDARDS.filter(function(s){
        if(c && s.category!==c) return false;
        if(q && !(s.title.toLowerCase().indexOf(q)>=0 || (s.code||'').toLowerCase().indexOf(q)>=0)) return false;
        if(query && cat && s.category!==cat) return false;
        return true;
      });
      var pages=Math.max(1,Math.ceil(flt.length/PAGE));
      if(cur>pages) cur=pages;
      var slice=flt.slice((cur-1)*PAGE,cur*PAGE);
      document.getElementById('fltCount').textContent='共 '+flt.length+' 部 · 第 '+cur+'/'+pages+' 页';
      document.getElementById('fltList').innerHTML=slice.length?hotRows(slice):'<div class="empty"><div class="e-icon">⌕</div><h3>未找到匹配的规范</h3><p>试试更换关键词或分类</p></div>';
      bindRows();
      var pg='<button '+(cur<=1?'disabled':'')+' data-p="'+(cur-1)+'">‹</button>';
      var start=Math.max(1,cur-2), end=Math.min(pages,start+4); start=Math.max(1,end-4);
      for(var i=start;i<=end;i++) pg+='<button class="'+(i===cur?'on':'')+'" data-p="'+i+'">'+i+'</button>';
      pg+='<span class="info">'+cur+' / '+pages+'</span>';
      pg+='<button '+(cur>=pages?'disabled':'')+' data-p="'+(cur+1)+'">›</button>';
      var pager=document.getElementById('pager'); pager.innerHTML=pg;
      pager.querySelectorAll('button[data-p]').forEach(function(b){
        b.addEventListener('click',function(){ if(!b.disabled){cur=parseInt(b.getAttribute('data-p'));render();window.scrollTo({top:0,behavior:'smooth'});} });
      });
    }
    var t;
    document.getElementById('fltInput').addEventListener('input',function(){clearTimeout(t);t=setTimeout(function(){cur=1;render();},220);});
    document.getElementById('fltCat').addEventListener('change',function(){cur=1;render();});
    render();
  }

  /* ---------- 视图：高级全文搜索（结果直接展示原文） ---------- */
  function viewSearch(q){
    setNav('home');
    var st={ q:q||'', mode:'or', scope:'all', cat:'', y1:'', y2:'', sort:'rel', results:[], shown:0 };
    var cats={};
    STANDARDS.forEach(function(s){ cats[s.category]=(cats[s.category]||0)+1; });
    var years=STANDARDS.map(function(s){return parseInt(s.year);}).filter(function(y){return y>=1980&&y<2100;});
    var ymin=Math.min.apply(null,years), ymax=Math.max.apply(null,years);
    var opts='<option value="">全部分类</option>'+Object.keys(cats).sort().map(function(c){
      return '<option value="'+esc(c)+'">'+esc(c)+'（'+cats[c]+'）</option>';
    }).join('');

    app.innerHTML=
      '<section class="section">'+
        '<div class="section-head"><div class="section-title"><span class="bar"></span><div><h2>全文高级检索</h2><p>检索 '+STANDARDS.length+' 部规范、'+STANDARDS.reduce(function(a,s){return a+s.chapters.length;},0).toLocaleString()+' 节条文原文</p></div></div></div>'+
        '<div class="adv-search">'+
          '<div class="adv-main"><input type="text" id="advQ" placeholder="输入关键词，如：喷淋  疏散  防火分区  耐火极限" value="'+esc(st.q)+'"><button id="advGo">检索</button></div>'+
          '<div class="adv-filters">'+
            '<label>匹配 <select id="advMode"><option value="or">任一关键词</option><option value="and">全部关键词</option></select></label>'+
            '<label>范围 <select id="advScope"><option value="all">标题 + 全文</option><option value="title">仅标题编号</option><option value="full">仅正文全文</option></select></label>'+
            '<label>分类 <select id="advCat">'+opts+'</select></label>'+
            '<label>年份 <input type="number" id="advY1" placeholder="'+ymin+'" min="1900" max="2100"> — <input type="number" id="advY2" placeholder="'+ymax+'" min="1900" max="2100"></label>'+
            '<label>排序 <select id="advSort"><option value="rel">相关度</option><option value="new">年份新→旧</option><option value="old">年份旧→新</option></select></label>'+
          '</div>'+
          '<div class="adv-tip">支持空格分隔多个关键词 · 结果直接显示命中的条文原文，点击片段可就地展开全文</div>'+
        '</div>'+
        '<div id="advStat" class="adv-stat"></div>'+
        '<div id="advResults" class="adv-results"></div>'+
        '<div id="advMore" class="adv-more"></div>'+
      '</section>';

    var $=function(id){return document.getElementById(id);};
    $('advMode').value=st.mode; $('advScope').value=st.scope; $('advSort').value=st.sort;
    function collect(){
      st.q=$('advQ').value.trim(); st.mode=$('advMode').value; st.scope=$('advScope').value;
      st.cat=$('advCat').value; st.y1=$('advY1').value; st.y2=$('advY2').value; st.sort=$('advSort').value;
    }
    function compute(){
      collect();
      var terms=makeTerms(st.q);
      st.terms=terms;
      var list=[];
      if(!terms.length){ st.results=[]; st.shown=0; renderResults(true); return; }
      var useIdx = st.scope!=='title';
      var useTitle = st.scope!=='full';
      function titleHit(s,t){
        var k=t.q.toLowerCase();
        return s.title.toLowerCase().indexOf(k)>=0 || (s.code||'').toLowerCase().indexOf(k)>=0;
      }
          var idxMap={};
          if(useIdx){
            loadIndex(function(idx){
              if(idx){
                var arr=indexSearch(terms,st.mode);
                arr.forEach(function(x){idxMap[x.id]=x;});
              }
              finish();
            });
          } else finish();
          function finish(){
            STANDARDS.forEach(function(s){
              if(st.cat && s.category!==st.cat) return;
              var y=parseInt(s.year);
              if(st.y1 && (!y || y<parseInt(st.y1))) return;
              if(st.y2 && (!y || y>parseInt(st.y2))) return;
              var tHit=0;
              terms.forEach(function(t){ if(useTitle && titleHit(s,t)) tHit++; });
              var ix=idxMap[s.id];
              // 每个词：标题命中 或 索引覆盖率命中
              var hitTerms=0, ratioSum=0;
              terms.forEach(function(t,i){
                var a=useTitle&&titleHit(s,t);
                var b=ix && ix.covs[i] && ix.covs[i].ok;
                if(a||b){ hitTerms++; if(b) ratioSum+=ix.covs[i].ratio; }
              });
              if(st.mode==='and' && hitTerms<terms.length) return;
              if(st.mode==='or' && hitTerms===0) return;
              // 相关度：命中词数 + 覆盖率 + 标题命中加权
              var score=hitTerms*12 + Math.round(ratioSum*15) + tHit*6;
              list.push({s:s, score:score, terms:terms});
            });
        if(st.sort==='new') list.sort(function(a,b){return (parseInt(b.s.year)||0)-(parseInt(a.s.year)||0);});
        else if(st.sort==='old') list.sort(function(a,b){return (parseInt(a.s.year)||0)-(parseInt(b.s.year)||0);});
        else list.sort(function(a,b){return b.score-a.score || (parseInt(b.s.year)||0)-(parseInt(a.s.year)||0);});
        st.results=list; st.shown=0;
        renderResults(true);
      }
    }
    function renderResults(reset){
      if(reset){ st.shown=0; $('advResults').innerHTML=''; }
      var list=st.results;
      if(!st.q){ $('advStat').textContent='请输入关键词开始检索'; $('advMore').innerHTML=''; return; }
      if(!list.length){
        $('advStat').textContent='共 0 条结果';
        $('advResults').innerHTML='<div class="empty"><div class="e-icon">⌕</div><h3>没有找到相关内容</h3><p>试试更简短的关键词，或切换为「任一关键词」模式</p></div>';
        $('advMore').innerHTML=''; return;
      }
      $('advStat').textContent='共找到 '+list.length+' 部相关规范 · 已显示 '+Math.min(st.shown+10,list.length)+' 部';
      var html='';
      for(var i=st.shown;i<Math.min(st.shown+10,list.length);i++){
        var r=list[i], s=r.s;
        html+='<div class="res-card" data-id="'+s.id+'" data-i="'+i+'">'+
          '<div class="res-head"><span class="res-code '+codeClass(s.code)+'">'+(s.code?esc(s.code):'—')+'</span>'+
          '<div class="res-title"><a href="#/standard/'+s.id+'">'+esc(s.title)+'</a>'+
          '<div class="res-meta"><span>'+esc(s.category)+'</span>'+(s.year?'<span>'+esc(s.year)+' 版</span>':'')+'<span>'+s.chapters.length+' 节</span><span class="res-score">相关度 '+r.score+'</span></div></div>'+
          '<a class="res-open" href="#/standard/'+s.id+'">阅读全文 →</a></div>'+
          '<div class="res-snips" id="snips_'+s.id+'"><div class="snip-loading">正在检索原文片段…</div></div>'+
        '</div>';
      }
      $('advResults').insertAdjacentHTML('beforeend',html);
      st.shown=Math.min(st.shown+10,list.length);
      $('advMore').innerHTML = st.shown<list.length ? '<button id="advLoadMore">加载更多结果</button>' : '';
      if($('advLoadMore')) $('advLoadMore').addEventListener('click',function(){renderResults(false);});
      // 异步填充原文片段
      Array.prototype.forEach.call($('advResults').querySelectorAll('.res-card'),function(card){
        if(card.getAttribute('data-loaded')==='1') return;
        var id=parseInt(card.getAttribute('data-id'));
        card.setAttribute('data-loaded','1');
        loadFull(id,function(chs){
          var box=document.getElementById('snips_'+id); if(!box) return;
          var snips=extractSnippets(chs,st.terms||makeTerms(st.q),3);
          if(!snips.length){ box.innerHTML='<div class="snip-none">标题命中 · 正文中未出现该关键词</div>'; return; }
          var keys=makeTerms(st.q).map(function(t){return t.q;});
          box.innerHTML=snips.map(function(sn){
            return '<div class="snip" data-ch="'+sn.ch+'"><div class="snip-t">'+esc(sn.title)+'</div>'+
              '<div class="snip-x">'+hl(sn.text,keys)+'</div>'+
              '<div class="snip-act"><span class="snip-inline">展开此节原文</span> · <a href="#/standard/'+id+'?ch='+sn.ch+'">在详情中查看 →</a></div>'+
              '<div class="inline-body" style="display:none"></div></div>';
          }).join('');
          box.querySelectorAll('.snip').forEach(function(el){
            var ch=parseInt(el.getAttribute('data-ch')), body=el.querySelector('.inline-body');
            el.querySelector('.snip-inline').addEventListener('click',function(){
              if(body.style.display!=='none'){ body.style.display='none'; return; }
              var chs=CACHE[id]||[];
              if(!body.innerHTML){
                var c=chs[ch]||{};
                body.innerHTML='<div class="inline-full">'+((c.text||'').split('\n').filter(function(l){return l.trim();}).map(function(l){return '<p>'+esc(l.trim())+'</p>';}).join(''))+'</div>';
              }
              body.style.display='block';
            });
          });
        });
      });
    }
    $('advGo').addEventListener('click',compute);
    $('advQ').addEventListener('keydown',function(e){if(e.key==='Enter')compute();});
    ['advMode','advScope','advCat','advY1','advY2','advSort'].forEach(function(id){
      $(id).addEventListener('change',compute);
    });
    if(st.q) compute();
    else $('advStat').textContent='请输入关键词开始检索';
  }
  function viewStandard(id, chIdx){
    setNav('library');
    var s=null;
    for(var i=0;i<STANDARDS.length;i++){ if(STANDARDS[i].id===parseInt(id)){ s=STANDARDS[i]; break; } }
    if(!s){ app.innerHTML='<div class="empty"><h3>规范不存在</h3></div>'; return; }

    app.innerHTML =
      '<section class="section">'+
        '<div class="detail-head">'+
          '<div class="crumb"><a href="#/">首页</a><span>›</span><a href="#/library?cat='+encodeURIComponent(s.category)+'">'+esc(s.category)+'</a><span>›</span>正文</div>'+
          '<h1 class="detail-title">'+esc(s.title)+'</h1>'+
          '<div class="detail-meta">'+
            '<span><b>标准编号</b>'+(s.code?esc(s.code):'—')+'</span>'+
            '<span><b>分类</b>'+esc(s.category)+'</span>'+
            (s.year?'<span><b>年份</b>'+esc(s.year)+'</span>':'')+
            '<span><b>章节</b>'+s.chapters.length+' 节</span>'+
          '</div>'+
        '</div>'+
        '<div class="detail-layout">'+
          '<aside class="toc-panel"><div class="toc-head">目录导航 <span class="toc-search">☰</span></div><div class="toc-list" id="tocList"></div></aside>'+
          '<div class="reader" id="reader"><div class="loading"><span class="spinner"></span> 正在加载全文…</div></div>'+
        '</div>'+
      '</section>';

    var toc = document.getElementById('tocList');
    toc.innerHTML = s.chapters.map(function(ch,i){
      var lv = /^\d+\s/.test(ch.title)?' lv1':'';
      return '<a data-i="'+i+'" class="'+lv.trim()+'">'+esc(ch.title)+'</a>';
    }).join('');

    loadFull(s.id,function(chapters){
      window._chapters = chapters;
      var first = chapters.findIndex(function(c){return c.text && c.text.length>20;});
      var target = (chIdx!=null && !isNaN(parseInt(chIdx))) ? parseInt(chIdx) : first;
      renderChapter(target<0?0:target);
    });
    renderSimilar(s);

    toc.querySelectorAll('a').forEach(function(a){
      a.addEventListener('click',function(){ renderChapter(parseInt(a.getAttribute('data-i'))); });
    });
  }

  // 相似规范：基于全文 bigram 集合的 Jaccard 相似度
  function renderSimilar(s){
    var box=document.createElement('div');
    box.className='similar-box';
    box.innerHTML='<div class="similar-head"><span class="bar"></span><h3>相似规范推荐</h3><span class="similar-note">内容相近，可一并查阅</span></div><div class="similar-list" id="simList"><div class="snip-loading">正在计算相似度…</div></div>';
    var section=app.querySelector('.detail-layout');
    if(section && section.parentNode) section.parentNode.appendChild(box);
    loadIndex(function(idx){
      var el=document.getElementById('simList'); if(!el) return;
      if(!idx){ el.innerHTML='<div class="snip-none">相似度计算暂不可用</div>'; return; }
      var base=decodeSet(s.id); if(!base){ el.innerHTML='<div class="snip-none">相似度计算暂不可用</div>'; return; }
      var catBoost={}; catBoost[s.category]=1;
      var sims=[];
      STANDARDS.forEach(function(o){
        if(o.id===s.id) return;
        var set=decodeSet(o.id); if(!set||!set.size) return;
        var inter=0;
        if(base.size<=set.size){ base.forEach(function(h){ if(set.has(h)) inter++; }); }
        else { set.forEach(function(h){ if(base.has(h)) inter++; }); }
        if(!inter) return;
        var jac=inter/(base.size+set.size-inter);
        if(o.category===s.category) jac*=1.15;
        sims.push({o:o,j:jac});
      });
      sims.sort(function(a,b){return b.j-a.j;});
      sims=sims.slice(0,6);
      el.innerHTML=sims.length?sims.map(function(x){
        return '<div class="sim-row" data-id="'+x.o.id+'"><span class="sim-code '+codeClass(x.o.code)+'">'+(x.o.code?esc(x.o.code):'—')+'</span>'+
          '<span class="sim-t">'+esc(x.o.title)+'</span><span class="sim-pct">'+Math.min(99,Math.round(x.j*260))+'%</span></div>';
      }).join(''):'<div class="snip-none">暂无相似规范</div>';
      el.querySelectorAll('.sim-row').forEach(function(row){
        row.addEventListener('click',function(){ location.hash='#/standard/'+row.getAttribute('data-id'); });
      });
    });
  }

  var BATCH_CACHE={}, BATCH_PENDING={};
  function loadBatch(batch, cb){
    if(BATCH_CACHE[batch]){ cb(BATCH_CACHE[batch]); return; }
    if(BATCH_PENDING[batch]){ BATCH_PENDING[batch].push(cb); return; }
    BATCH_PENDING[batch]=[cb];
    fetch('data/full/b_'+batch+'.json'+SHARECODE).then(function(r){return r.json();}).then(function(d){
      BATCH_CACHE[batch]=d;
      var list=BATCH_PENDING[batch]; BATCH_PENDING[batch]=null;
      list.forEach(function(f){f(d);});
    }).catch(function(){
      var list=BATCH_PENDING[batch]; BATCH_PENDING[batch]=null;
      list.forEach(function(f){f({});});
    });
  }
  function loadFull(id, cb){
    if(CACHE[id]){ cb(CACHE[id]); return; }
    loadBatch(Math.floor(id/50), function(d){
      var chapters = d[String(id)] || [];
      CACHE[id]=chapters; cb(chapters);
    });
  }

  function renderChapter(i){
    var chapters = window._chapters||[];
    if(!chapters.length) return;
    if(i<0) i=0; if(i>=chapters.length) i=chapters.length-1;
    var ch=chapters[i];
    var s = currentStandard();
    // 将条文按行渲染，识别条号开头
    var lines=(ch.text||'').split('\n').filter(function(l){return l.trim();});
    var body = lines.map(function(l){
      var t=l.trim();
      var isArticle=/^\d+\.\d+\.\d+/.test(t)||/^\d+\.\d+/.test(t);
      return '<div class="article"'+(isArticle?'':' style="padding-left:0"')+'>'+esc(t)+'</div>';
    }).join('');

    var reader=document.getElementById('reader');
    reader.innerHTML =
      '<article class="reader-chapter">'+
        '<h2>'+esc(ch.title)+'</h2>'+
        '<div class="reader-body">'+(body||'<p style="color:#8792a6;text-align:center">本章节暂无正文内容</p>')+'</div>'+
        '<div class="reader-nav">'+
          '<button '+(i<=0?'disabled':'')+' data-go="'+(i-1)+'">‹ 上一节</button>'+
          '<button '+(i>=chapters.length-1?'disabled':'')+' data-go="'+(i+1)+'">下一节 ›</button>'+
        '</div>'+
        '<div class="src-note">本文内容来源于公开的国家/行业消防规范 · 条文版权归原标准发布机构所有<br>仅供学习参考，正式应用请以官方发布文本为准 · <a href="'+esc(ch.href||'')+'" target="_blank" rel="noopener">查看原始出处 ↗</a></div>'+
      '</article>';
    reader.querySelectorAll('button[data-go]').forEach(function(b){
      b.addEventListener('click',function(){ renderChapter(parseInt(b.getAttribute('data-go'))); });
    });
    // 高亮当前目录
    var tocLinks=document.querySelectorAll('#tocList a');
    tocLinks.forEach(function(a,idx){ a.classList.toggle('on', idx===parseInt(i)); });
    if(tocLinks[i]) tocLinks[i].scrollIntoView({block:'nearest'});
  }

  function currentStandard(){
    var h=parseHash();
    var m=/(?:standard)\/(\d+)/.exec(h.path);
    if(!m) return null;
    var id=parseInt(m[1]);
    return STANDARDS.find(function(s){return s.id===id;});
  }

  /* ---------- 视图：分类索引页 ---------- */
  function viewCategories(){
    setNav('categories');
    var cats={};
    STANDARDS.forEach(function(s){ cats[s.category]=(cats[s.category]||0)+1; });
    var html='<section class="section"><div class="section-head"><div class="section-title"><span class="bar"></span><div><h2>分类索引</h2><p>按规范性质快速定位</p></div></div></div><div class="cat-grid">';
    Object.keys(cats).sort(function(a,b){return cats[b]-cats[a];}).forEach(function(c){
      html+='<div class="cat-card" data-cat="'+esc(c)+'"><div class="cc-top"><span class="cc-icon">'+esc(CAT_ICON[c]||'规')+'</span><span class="cc-num">'+cats[c]+'<small>部</small></span></div><h3>'+esc(c)+'</h3><p>'+esc(CAT_DESC[c]||'相关消防技术规范汇编')+'</p></div>';
    });
    html+='</div></section>';
    app.innerHTML=html;
    app.querySelectorAll('.cat-card').forEach(function(el){
      el.addEventListener('click',function(){ navigate('#/library?cat='+encodeURIComponent(el.getAttribute('data-cat'))); });
    });
  }

  /* ---------- 视图：关于 ---------- */
  function viewAbout(){
    setNav('about');
    var totalCh=STANDARDS.reduce(function(a,s){return a+s.chapters.length;},0);
    app.innerHTML='<section class="section"><div class="about-card">'+
      '<h3>平台简介</h3><p>消防规范查询平台是一个面向工程技术人员、消防安全管理人员与评估从业者的公益性资料整理项目。平台汇集建筑防火、消防设施、消防产品、消防管理等领域国家标准与行业标准，提供分类检索、关键词查询与全文在线阅读功能。</p>'+
      '<div class="about-highlight"><div><b>'+STANDARDS.length+'</b><span>收录规范</span></div><div><b>'+totalCh+'</b><span>全文章节</span></div><div><b>2026.12</b><span>数据版本</span></div></div>'+
      '<h3>功能特点</h3><ul>'+
      '<li>按标准性质（国家标准、行业标准、通用规范、管理文件等）分类浏览</li>'+
      '<li>支持规范名称、标准编号、多关键词全文检索（任一/全部匹配、分类与年份筛选）</li>'+
      '<li>搜索结果直接展示命中的条文原文片段并高亮关键词，可就地展开完整原文</li>'+
      '<li>每部规范提供完整章节目录，可在线阅读条文全文及条文说明，并推荐相似规范</li>'+
      '<li>响应式设计，电脑、平板、手机均可流畅使用</li>'+
      '</ul>'+
      '<h3>数据说明与版权</h3><p>本站规范内容整理自公开渠道的国家标准与消防行业规范。相关条文的著作权及解释权归原标准发布机构所有。本站不对内容的准确性、完整性作任何承诺，仅供学习与技术参考之用；在正式工程设计、施工、验收及评估工作中，请以官方正式发布文本为准。</p>'+
      '<h3>数据来源</h3><p>内容参考中国建筑科学研究院建筑防火研究所公开整理的消防规范资料库（gf.cabr-fire.com）。本站为独立整理的查询工具，与上述机构无隶属关系。</p>'+
      '</div></section>';
  }

  /* ---------- 路由 ---------- */
  function route(){
    window.scrollTo(0,0);
    var r=parseHash();
    var p=r.path;
    if(p==='home'||p===''){ viewHome(); }
    else if(p==='library'){ viewLibrary(null, r.q.cat||null); }
    else if(p==='categories'){ viewCategories(); }
    else if(p==='about'){ viewAbout(); }
    else if(p==='search'){ viewSearch(r.q.q||''); }
    else if(/^standard\/\d+/.test(p)){ viewHome(); viewStandard(p.split('/')[1], r.q.ch); }
    else { viewHome(); }
  }

  /* ---------- 搜索浮层 ---------- */
  function initSearchOverlay(){
    var ov=document.getElementById('searchOverlay');
    var inp=document.getElementById('overlaySearch');
    var res=document.getElementById('overlayResults');
    function open(){ ov.classList.add('open'); inp.value=''; res.innerHTML=''; inp.focus(); }
    function close(){ ov.classList.remove('open'); }
    document.getElementById('headerSearchBtn').addEventListener('click',open);
    document.getElementById('overlayClose').addEventListener('click',close);
    ov.addEventListener('click',function(e){ if(e.target===ov) close(); });
    document.addEventListener('keydown',function(e){ if(e.key==='Escape') close(); });
    function doSearch(){
      var q=inp.value.trim(); if(!q) return;
      navigate('#/search?q='+encodeURIComponent(q)); close();
    }
    document.getElementById('overlayGo').addEventListener('click',doSearch);
    inp.addEventListener('keydown',function(e){ if(e.key==='Enter') doSearch(); });
    inp.addEventListener('input',function(){
      var raw=inp.value.trim();
      if(!raw){res.innerHTML='';return;}
      var q=raw.toLowerCase();
      var titleMatches=STANDARDS.filter(function(s){return s.title.toLowerCase().indexOf(q)>=0||(s.code||'').toLowerCase().indexOf(q)>=0;});
      function paint(ids){
        var list=ids.slice(0,10).map(function(id){return STANDARDS.find(function(s){return s.id===id;});}).filter(Boolean);
        res.innerHTML=list.length?list.map(function(s){
          return '<div class="so-item" data-id="'+s.id+'"><span class="si-code">'+(s.code?esc(s.code):'—')+'</span><span class="si-t">'+esc(s.title)+'</span></div>';
        }).join('')+(titleMatches.length?'':'<div class="so-hint">按 Enter 查看完整检索结果</div>'):'<div class="so-empty">没有匹配结果</div>';
        res.querySelectorAll('.so-item').forEach(function(it){
          it.addEventListener('click',function(){navigate('#/standard/'+it.getAttribute('data-id'));close();});
        });
      }
      var ids=titleMatches.map(function(s){return s.id;});
      paint(ids);
      loadIndex(function(idx){
        if(idx && inp.value.trim()===raw){
          var arr=indexSearch(makeTerms(raw),'or');
          var all=ids.slice();
          arr.forEach(function(x){ if(all.indexOf(x.id)<0) all.push(x.id); });
          paint(all);
        }
      });
    });
  }

  /* ---------- 初始化 ---------- */
  function init(){
    fetch('data/standards.json'+SHARECODE).then(function(r){return r.json();}).then(function(d){
      STANDARDS=d;
      loading.style.display='none';
      document.getElementById('statStd').textContent=STANDARDS.length;
      var totalCh=STANDARDS.reduce(function(a,s){return a+s.chapters.length;},0);
      document.getElementById('statCh').textContent=totalCh.toLocaleString();
      document.getElementById('statCat').textContent=Object.keys(STANDARDS.reduce(function(a,s){a[s.category]=1;return a;},{})).length;
      initSearchOverlay();
      route();
    }).catch(function(e){
      loading.innerHTML='<div style="color:#c0392b">数据加载失败，请确认通过本地服务器或在线访问打开本页面。</div>';
    });
    window.addEventListener('hashchange',route);

    // hero 搜索
    function heroGo(){
      var q=document.getElementById('heroSearch').value.trim();
      if(q) navigate('#/search?q='+encodeURIComponent(q));
    }
    document.getElementById('heroSearchBtn').addEventListener('click',heroGo);
    document.getElementById('heroSearch').addEventListener('keydown',function(e){if(e.key==='Enter')heroGo();});

    // 回到顶部 & header 阴影
    var bt=document.getElementById('backTop'), hd=document.getElementById('siteHeader');
    window.addEventListener('scroll',function(){
      bt.classList.toggle('show', window.scrollY>400);
      hd.classList.toggle('scrolled', window.scrollY>20);
    });
    bt.addEventListener('click',function(){window.scrollTo({top:0,behavior:'smooth'});});
  }

  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',init);
  else init();
})();
