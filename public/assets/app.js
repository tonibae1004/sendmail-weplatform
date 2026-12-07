/* 위플랫폼 메일 자동화 - 프론트엔드 SPA */
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => Number(n || 0).toLocaleString('ko-KR');
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
  const dt = (s) => (s ? String(s).slice(0, 16) : '-');

  let META = { industries: [], platforms: [], categoryTree: {}, smtp: {} };

  // ---------- API ----------
  async function api(path, opts = {}) {
    const o = { method: opts.method || 'GET', headers: {} };
    if (opts.body instanceof FormData) o.body = opts.body;
    else if (opts.body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(opts.body); }
    const res = await fetch('/api' + path, o);
    if (res.status === 401) { location.href = '/login.html'; throw new Error('로그인 필요'); }
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((data && data.error) || `요청 실패 (${res.status})`);
    return data;
  }

  // ---------- UI helpers ----------
  function toast(msg, type = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + type; el.textContent = msg;
    $('#toastRoot').appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }
  function modal(html, { wide = false } = {}) {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-bg"><div class="modal ${wide ? 'wide' : ''}">${html}</div></div>`;
    const close = () => { root.innerHTML = ''; };
    root.querySelector('.modal-bg').addEventListener('click', (e) => { if (e.target.classList.contains('modal-bg')) close(); });
    $$('[data-close]', root).forEach(b => b.addEventListener('click', close));
    return { root, close, el: root.querySelector('.modal') };
  }
  const confirmBox = (msg) => new Promise((resolve) => {
    const m = modal(`<div class="modal-head"><h3>확인</h3></div><p style="white-space:pre-line">${esc(msg)}</p><div class="modal-foot"><button class="btn" data-close>취소</button><button class="btn btn-primary" id="cfOk">확인</button></div>`);
    $('#cfOk', m.el).onclick = () => { m.close(); resolve(true); };
    m.root.querySelector('.modal-bg').addEventListener('click', () => resolve(false), { once: true });
    $$('[data-close]', m.root).forEach(b => b.addEventListener('click', () => resolve(false)));
  });
  const opts = (arr, sel = '', blank = '선택') => `<option value="">${blank}</option>` + arr.map(v => `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${esc(v)}</option>`).join('');
  const industryOpts = (sel = '', blank = '업종 선택') => opts(META.industries, sel, blank);
  const tag = (txt, cls = '') => `<span class="tag ${cls}">${esc(txt)}</span>`;
  const statusTag = (s) => ({ sent: tag('발송완료', 'ok'), failed: tag('실패', 'bad'), skipped: tag('제외', 'warn'), queued: tag('대기', 'info'), scheduled: tag('예약', 'info'), held: tag('예약', 'info'), sending: tag('발송중', 'info'), done: tag('완료', 'ok'), error: tag('오류', 'bad'), running: tag('수집중', 'info') }[s] || tag(s));
  const replyTag = (s) => ({ '회신': tag('회신', 'ok'), '관심': tag('관심', 'info'), '미팅': tag('미팅', 'dark'), '거절': tag('거절', 'bad'), '미응답': tag('미응답') }[s] || tag(s));
  const kindName = (k) => (k === 'newsletter' ? '뉴스레터' : '레퍼런스');
  const platformName = (k) => (META.platforms.find(p => p.key === k) || {}).name || k || '-';

  // 카테고리 대/중/소 연동 셀렉트
  function categorySelects(container, { industry = '', mid = '', sub = '' } = {}) {
    const tree = META.categoryTree;
    container.innerHTML = `
      <label class="field"><span>대분류 (업종)</span><select name="industry">${opts(Object.keys(tree), industry, '대분류 선택')}</select></label>
      <label class="field"><span>중분류</span><select name="category_mid"><option value="">중분류 선택</option></select></label>
      <label class="field"><span>소분류</span><select name="category_sub"><option value="">소분류 선택</option></select></label>`;
    const sI = $('[name=industry]', container), sM = $('[name=category_mid]', container), sS = $('[name=category_sub]', container);
    const fillMid = () => { sM.innerHTML = opts(Object.keys(tree[sI.value] || {}), mid, '중분류 선택'); fillSub(); };
    const fillSub = () => { sS.innerHTML = opts((tree[sI.value] || {})[sM.value] || [], sub, '소분류 선택'); };
    sI.addEventListener('change', () => { mid = ''; sub = ''; fillMid(); });
    sM.addEventListener('change', () => { sub = ''; fillSub(); });
    fillMid();
  }

  function fileDrop(el, onFile, accept = '.xlsx,.xls,.csv') {
    el.innerHTML = `<input type="file" accept="${accept}"><div class="dz-text">${el.dataset.text || '파일을 끌어다 놓거나 클릭하여 선택'}</div><div class="small dz-name"></div>`;
    const input = $('input', el);
    el.addEventListener('click', () => input.click());
    input.addEventListener('change', () => { if (input.files[0]) { $('.dz-name', el).textContent = input.files[0].name; onFile(input.files[0]); } });
    ['dragenter', 'dragover'].forEach(ev => el.addEventListener(ev, e => { e.preventDefault(); el.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => el.addEventListener(ev, e => { e.preventDefault(); el.classList.remove('over'); }));
    el.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) { $('.dz-name', el).textContent = f.name; onFile(f); } });
  }

  // ---------- 라우팅 ----------
  const routes = {};
  const EXT = {};          // sales.js가 채우는 확장 화면 (대시보드 · DB 현황 · 본문 양식 · API 관리)
  let pollTimer = null;
  function navigate() {
    const hash = location.hash.replace(/^#\/?/, '') || 'dashboard';
    const [page, sub] = hash.split('/');
    $$('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.route === page));
    $('.nav-group').classList.toggle('open', page === 'manage');
    $$('.nav-sub a').forEach(a => a.classList.toggle('active', page === 'manage' && a.dataset.sub === (sub || 'blocked')));
    $('#sidebar').classList.remove('open');
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    const fn = routes[page] || routes.dashboard;
    $('#topbarRight').innerHTML = '';
    $('#content').innerHTML = '<div class="loading">불러오는 중…</div>';
    Promise.resolve(fn(sub)).catch(e => { $('#content').innerHTML = `<div class="card"><div class="error-text">${esc(e.message)}</div></div>`; });
  }

  // =====================================================================
  // 1. 대시보드
  // =====================================================================
  routes.dashboard = async () => {
    $('#pageTitle').textContent = '대시보드';
    const render = async (from = '', to = '') => {
      const d = await api(`/dashboard?from=${from}&to=${to}`);
      const t = d.totals;
      const replyAll = (t.replied || 0) + (t.interested || 0) + (t.meeting || 0);
      const maxSent = Math.max(1, ...d.byIndustry.map(r => r.sent));
      const maxDaily = Math.max(1, ...d.daily.map(r => r.sent));
      $('#content').innerHTML = `
        <div class="inline mb">
          <input type="date" class="input" style="width:160px" id="dFrom" value="${from}"> ~ <input type="date" class="input" style="width:160px" id="dTo" value="${to}">
          <button class="btn btn-sm" id="dApply">조회</button><button class="btn btn-sm" id="dReset">전체</button>
        </div>
        <div class="grid grid-6 mb">
          <div class="kpi accent"><div class="label">총 발송</div><div class="value">${fmt(t.sent)}</div><div class="hint">실패 ${fmt(t.failed)} · 제외 ${fmt(t.skipped)}</div></div>
          <div class="kpi"><div class="label">회신</div><div class="value">${fmt(t.replied)}</div><div class="hint">회신율 ${pct(t.replied, t.sent)}%</div></div>
          <div class="kpi"><div class="label">관심 / 미팅</div><div class="value">${fmt(t.interested)} / ${fmt(t.meeting)}</div><div class="hint">긍정 응답률 ${pct(replyAll, t.sent)}%</div></div>
          <div class="kpi"><div class="label">거절</div><div class="value">${fmt(t.rejected)}</div><div class="hint">거절률 ${pct(t.rejected, t.sent)}%</div></div>
          <div class="kpi"><div class="label">미응답</div><div class="value">${fmt(t.noreply)}</div><div class="hint">${pct(t.noreply, t.sent)}%</div></div>
          <div class="kpi"><div class="label">신규 문의</div><div class="value" style="color:${d.counts.newInquiries ? 'var(--bad)' : 'inherit'}">${fmt(d.counts.newInquiries)}</div><div class="hint"><a href="#/manage/inquiries">고객 관리 바로가기</a></div></div>
        </div>
        <div class="grid grid-2">
          <div class="card">
            <div class="card-head"><div><h2>업종별 성과 분석</h2><div class="sub">발송 · 회신 · 거절 · 미응답</div></div>
              <div class="legend"><span><i class="c-reply"></i>회신</span><span><i class="c-interest"></i>관심</span><span><i class="c-meeting"></i>미팅</span><span><i class="c-reject"></i>거절</span><span><i class="c-none"></i>미응답</span></div></div>
            <div class="table-wrap"><table>
              <thead><tr><th>업종</th><th class="num">발송</th><th class="num">회신</th><th class="num">거절</th><th class="num">미응답</th><th class="num">회신율</th><th style="width:28%">분포</th></tr></thead>
              <tbody>${d.byIndustry.length ? d.byIndustry.map(r => {
                const s = r.sent || 1;
                return `<tr><td><b>${esc(r.industry)}</b></td><td class="num">${fmt(r.sent)}</td><td class="num">${fmt(r.replied + r.interested + r.meeting)}</td><td class="num">${fmt(r.rejected)}</td><td class="num">${fmt(r.noreply)}</td><td class="num">${pct(r.replied + r.interested + r.meeting, r.sent)}%</td>
                <td><div class="stack"><i class="c-reply" style="width:${r.replied / s * 100}%"></i><i class="c-interest" style="width:${r.interested / s * 100}%"></i><i class="c-meeting" style="width:${r.meeting / s * 100}%"></i><i class="c-reject" style="width:${r.rejected / s * 100}%"></i><i class="c-none" style="width:${r.noreply / s * 100}%"></i></div></td></tr>`;
              }).join('') : '<tr><td colspan="7" class="empty">아직 발송 데이터가 없습니다. 메일 발송 후 성과가 집계됩니다.</td></tr>'}</tbody></table></div>
          </div>
          <div class="card">
            <div class="card-head"><div><h2>최근 30일 발송 추이</h2><div class="sub">일별 발송(막대) · 긍정 응답(점)</div></div></div>
            ${d.daily.length ? `<svg viewBox="0 0 600 180" width="100%" height="180" style="display:block">
              ${d.daily.map((r, i) => { const w = 600 / d.daily.length; const h = r.sent / maxDaily * 140; const rh = r.replied / maxDaily * 140; return `<rect x="${i * w + 2}" y="${160 - h}" width="${Math.max(2, w - 4)}" height="${h}" rx="3" fill="#5CC8FF"><title>${r.day} 발송 ${r.sent}</title></rect><circle cx="${i * w + w / 2}" cy="${160 - rh}" r="3" fill="#2EB872"><title>${r.day} 응답 ${r.replied}</title></circle><text x="${i * w + w / 2}" y="175" font-size="9" text-anchor="middle" fill="#6B7075">${d.daily.length <= 15 || i % 3 === 0 ? r.day.slice(5) : ''}</text>`; }).join('')}
            </svg>` : '<div class="empty">최근 30일 발송 내역이 없습니다.</div>'}
            <hr>
            <div class="grid grid-3">
              ${d.byKind.map(k => `<div><div class="muted small">${kindName(k.kind)} 캠페인</div><div style="font-size:20px;font-weight:800">${fmt(k.campaigns)}건</div><div class="small muted">발송 ${fmt(k.sent)} · 실패 ${fmt(k.failed)}</div></div>`).join('')}
              <div><div class="muted small">업체 DB</div><div style="font-size:20px;font-weight:800">${fmt(d.counts.companies)}</div><div class="small muted">이메일 보유 ${fmt(d.counts.companiesWithEmail)}</div></div>
              <div><div class="muted small">영업정지 / 기광고주</div><div style="font-size:20px;font-weight:800">${fmt(d.counts.blocked)} / ${fmt(d.counts.advertisers)}</div></div>
              <div><div class="muted small">레퍼런스 / 뉴스레터</div><div style="font-size:20px;font-weight:800">${fmt(d.counts.references)} / ${fmt(d.counts.newsletters)}</div></div>
            </div>
          </div>
        </div>
        <div class="grid grid-2">
          <div class="card">
            <div class="card-head"><h2>최근 발송 캠페인</h2><a href="#/mail/history" class="small">전체 보기</a></div>
            <div class="table-wrap"><table><thead><tr><th>일시</th><th>구분</th><th>업종</th><th>제목</th><th class="num">발송/실패/제외</th><th>상태</th></tr></thead>
            <tbody>${d.recent.length ? d.recent.map(c => `<tr><td class="small">${dt(c.created_at)}</td><td>${tag(kindName(c.kind), c.kind === 'newsletter' ? 'info' : 'dark')}</td><td>${esc(c.industry || '-')}</td><td><span class="ellipsis">${esc(c.subject)}</span></td><td class="num">${c.sent}/${c.failed}/${c.skipped}</td><td>${statusTag(c.status)}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">발송 내역이 없습니다.</td></tr>'}</tbody></table></div>
          </div>
          <div class="card">
            <div class="card-head"><h2>업종별 DB 현황</h2><a href="#/collect" class="small">DB수집</a></div>
            <div class="table-wrap"><table><thead><tr><th>업종</th><th class="num">업체 수</th><th class="num">이메일 보유</th><th style="width:40%"></th></tr></thead>
            <tbody>${d.companiesByIndustry.length ? d.companiesByIndustry.map(r => `<tr><td><b>${esc(r.industry)}</b></td><td class="num">${fmt(r.n)}</td><td class="num">${fmt(r.withEmail)}</td><td><div class="bar"><i style="width:${r.n / Math.max(1, d.companiesByIndustry[0].n) * 100}%"></i></div></td></tr>`).join('') : '<tr><td colspan="4" class="empty">등록된 업체 DB가 없습니다.</td></tr>'}</tbody></table></div>
          </div>
        </div>`;
      $('#dApply').onclick = () => render($('#dFrom').value, $('#dTo').value);
      $('#dReset').onclick = () => render();
    };
    await render();
  };

  // =====================================================================
  // 2. DB수집
  // =====================================================================
  routes.collect = async () => {
    $('#pageTitle').textContent = 'DB수집';
    $('#content').innerHTML = `
      <div class="tabs"><button class="tab active" data-tab="status">DB 현황</button><button class="tab" data-tab="platform">플랫폼/카테고리 수집</button><button class="tab" data-tab="excel">엑셀 업로드</button><button class="tab" data-tab="list">수집된 업체 DB</button></div>
      <div id="tab-status"><div class="loading">불러오는 중…</div></div>
      <div id="tab-platform" hidden>
        <div class="grid grid-2">
          <div class="card">
            <div class="card-head"><div><h2>플랫폼 선택</h2><div class="sub">여러 플랫폼을 동시에 선택할 수 있습니다</div></div></div>
            <div class="chips" id="platformChips">${META.platforms.map(p => `<label class="chip"><input type="checkbox" value="${p.key}">${esc(p.name)}</label>`).join('')}</div>
            <div class="inline mt"><button class="btn btn-xs" id="pAll">전체 선택</button><button class="btn btn-xs" id="pNone">해제</button></div>
          </div>
          <div class="card">
            <div class="card-head"><div><h2>카테고리 선택</h2><div class="sub">대 · 중 · 소 카테고리별로 업체와 웹사이트 링크를 수집합니다</div></div></div>
            <div class="form-row" id="catSel"></div>
            <label class="field"><span>검색 키워드 (선택)</span><input name="keyword" placeholder="비워두면 선택한 소/중/대분류명으로 검색"><span class="help">예: 비건 화장품, 반려동물 사료 등 더 구체적인 키워드로 수집할 수 있습니다.</span></label>
            <div class="inline"><button class="btn btn-primary" id="runCollect">수집 시작</button><span class="small muted" id="smtpNaverHint"></span></div>
          </div>
        </div>
        <div class="note">네이버는 네이버 검색 API(쇼핑)로 판매처명·링크를 수집합니다 (<a href="#/manage/api">관리 › API 관리</a>에서 키 등록). 그 외 플랫폼은 검색 페이지에서 판매자/브랜드 링크를 추출하며, 봇 차단 시 결과가 없을 수 있습니다. 이 경우 <b>엑셀 업로드</b>로 카테고리별 DB를 추가해 주세요.</div>
        <div class="card">
          <div class="card-head"><h2>수집 작업 현황</h2><button class="btn btn-sm" id="refreshJobs">새로고침</button></div>
          <div id="jobs"></div>
        </div>
      </div>
      <div id="tab-excel" hidden>
        <div class="grid grid-2">
          <div class="card">
            <div class="card-head"><div><h2>엑셀 파일로 DB 추가</h2><div class="sub">업체명 · 웹사이트 · 이메일 · 전화번호 · 특이사항 컬럼을 자동 인식합니다</div></div><a class="btn btn-sm" href="/api/templates/companies">템플릿 다운로드</a></div>
            <div class="form-row" id="catSelExcel"></div>
            <label class="field"><span>플랫폼 (선택)</span><select name="platform">${opts(META.platforms.map(p => p.name), '', '플랫폼 선택')}</select></label>
            <div class="inline mb"><label class="check"><input type="checkbox" id="allSheets"> 모든 시트 읽기</label><label class="check"><input type="checkbox" id="sheetAsIndustry"> 시트 이름을 업종으로 사용</label></div>
            <div class="dropzone" id="dzCompanies" data-text="엑셀(.xlsx/.xls/.csv) 파일을 끌어다 놓거나 클릭"></div>
            <div class="inline mt"><button class="btn btn-primary" id="uploadCompanies" disabled>업로드 및 등록</button><span id="uploadResult" class="small muted"></span></div>
          </div>
          <div class="card">
            <div class="card-head"><h2>인식 가능한 컬럼명</h2></div>
            <table><tbody>
              <tr><th>업체명</th><td>업체명, 회사명, 상호, 브랜드, 광고주, 쇼핑몰명, 스토어명</td></tr>
              <tr><th>웹사이트</th><td>웹사이트, 사이트, 홈페이지, URL, 링크, 스토어링크</td></tr>
              <tr><th>이메일</th><td>이메일, 메일, E-mail (여러 개는 쉼표로 구분)</td></tr>
              <tr><th>전화번호</th><td>전화번호, 연락처, 전화, TEL</td></tr>
              <tr><th>업종/분류</th><td>업종, 대분류, 중분류, 소분류 (없으면 좌측 선택값 적용)</td></tr>
              <tr><th>특이사항</th><td>특이사항, 비고, 메모, 담당자</td></tr>
            </tbody></table>
            <p class="small muted">헤더가 없는 파일은 A열 업체명 · B열 웹사이트 · C열 이메일 · D열 전화번호 순으로 읽습니다. 같은 이메일 또는 같은 업체명+도메인은 중복으로 건너뜁니다.</p>
          </div>
        </div>
      </div>
      <div id="tab-list" hidden></div>`;
    categorySelects($('#catSel'));
    categorySelects($('#catSelExcel'));
    const showStatus = () => { if (EXT.renderDbStatus) EXT.renderDbStatus($('#tab-status')).catch(e => { $('#tab-status').innerHTML = `<div class="card"><div class="error-text">${esc(e.message)}</div></div>`; }); };
    $$('.tab').forEach(b => b.onclick = () => { $$('.tab').forEach(x => x.classList.toggle('active', x === b)); ['status', 'platform', 'excel', 'list'].forEach(t => $('#tab-' + t).hidden = t !== b.dataset.tab); if (b.dataset.tab === 'list') renderCompanyList($('#tab-list')); if (b.dataset.tab === 'status') showStatus(); });
    showStatus();
    $$('#platformChips .chip').forEach(c => c.addEventListener('change', () => c.classList.toggle('on', $('input', c).checked)));
    $('#pAll').onclick = () => $$('#platformChips .chip').forEach(c => { $('input', c).checked = true; c.classList.add('on'); });
    $('#pNone').onclick = () => $$('#platformChips .chip').forEach(c => { $('input', c).checked = false; c.classList.remove('on'); });

    const loadJobs = async () => {
      const jobs = await api('/collect/jobs');
      $('#jobs').innerHTML = jobs.length ? `<div class="table-wrap"><table><thead><tr><th>일시</th><th>플랫폼</th><th>카테고리</th><th>키워드</th><th>상태</th><th class="num">수집/신규</th><th>메시지</th><th></th></tr></thead><tbody>
        ${jobs.map(j => `<tr><td class="small">${dt(j.created_at)}</td><td>${esc(platformName(j.platform))}</td><td>${esc([j.industry, j.category_mid, j.category_sub].filter(Boolean).join(' > ') || '-')}</td><td>${esc(j.keyword || '-')}</td><td>${statusTag(j.status)}</td><td class="num">${j.found}/${j.added}</td><td class="small">${esc(j.message || '')}</td><td><button class="btn btn-xs" data-del-job="${j.id}">삭제</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">수집 작업이 없습니다.</div>';
      $$('[data-del-job]').forEach(b => b.onclick = async () => { await api('/collect/jobs/' + b.dataset.delJob, { method: 'DELETE' }); loadJobs(); });
      if (jobs.some(j => j.status === 'queued' || j.status === 'running')) { if (!pollTimer) pollTimer = setInterval(loadJobs, 3000); }
      else if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };
    $('#refreshJobs').onclick = loadJobs;
    $('#runCollect').onclick = async () => {
      const platforms = $$('#platformChips input:checked').map(i => i.value);
      if (!platforms.length) return toast('플랫폼을 선택해 주세요.', 'bad');
      const body = { platforms, industry: $('#catSel [name=industry]').value, category_mid: $('#catSel [name=category_mid]').value, category_sub: $('#catSel [name=category_sub]').value, keyword: $('[name=keyword]').value.trim() };
      if (!body.industry && !body.keyword) return toast('대분류 또는 키워드를 입력해 주세요.', 'bad');
      try { await api('/collect/jobs', { method: 'POST', body }); toast(`${platforms.length}개 플랫폼 수집을 시작했습니다.`, 'ok'); loadJobs(); } catch (e) { toast(e.message, 'bad'); }
    };
    await loadJobs();

    let excelFile = null;
    fileDrop($('#dzCompanies'), f => { excelFile = f; $('#uploadCompanies').disabled = false; });
    $('#uploadCompanies').onclick = async () => {
      if (!excelFile) return;
      const fd = new FormData();
      fd.append('file', excelFile);
      fd.append('industry', $('#catSelExcel [name=industry]').value);
      fd.append('category_mid', $('#catSelExcel [name=category_mid]').value);
      fd.append('category_sub', $('#catSelExcel [name=category_sub]').value);
      fd.append('platform', $('#tab-excel [name=platform]').value);
      fd.append('allSheets', $('#allSheets').checked ? '1' : '0');
      fd.append('sheetAsIndustry', $('#sheetAsIndustry').checked ? '1' : '0');
      $('#uploadCompanies').disabled = true; $('#uploadResult').textContent = '업로드 중…';
      try { const r = await api('/companies/import', { method: 'POST', body: fd }); $('#uploadResult').textContent = `파일 ${fmt(r.parsed)}행 → 신규 ${fmt(r.added)}건 등록, 중복 ${fmt(r.duplicated)}건 제외`; toast('등록 완료', 'ok'); }
      catch (e) { $('#uploadResult').textContent = ''; toast(e.message, 'bad'); }
      $('#uploadCompanies').disabled = false;
    };
  };

  // 업체 DB 목록 (DB수집 탭 + 관리>고객 등록 공용)
  async function renderCompanyList(container, preset = {}) {
    const state = { q: '', industry: preset.industry || '', platform: '', hasEmail: '', page: 1, size: 50 };
    const draw = async () => {
      const d = await api(`/companies?q=${encodeURIComponent(state.q)}&industry=${encodeURIComponent(state.industry)}&platform=${encodeURIComponent(state.platform)}&hasEmail=${state.hasEmail}&page=${state.page}&size=${state.size}`);
      container.innerHTML = `<div class="card">
        <div class="card-head"><div><h2>업체 DB <span class="muted small">총 ${fmt(d.total)}건</span></h2></div>
          <div class="inline"><a class="btn btn-sm" href="/api/companies/export?industry=${encodeURIComponent(state.industry)}">엑셀 내보내기</a><button class="btn btn-sm btn-primary" id="addCompany">업체 추가</button></div></div>
        <div class="inline mb">
          <input class="input" style="width:220px" placeholder="업체명/이메일/사이트 검색" id="cq" value="${esc(state.q)}">
          <select class="select" style="width:150px" id="cind">${industryOpts(state.industry, '전체 업종')}</select>
          <select class="select" style="width:140px" id="cplat">${opts(META.platforms.map(p => p.key), state.platform, '전체 플랫폼').replace(/>([a-z0-9]+)</g, (m, k) => '>' + platformName(k) + '<')}</select>
          <label class="check"><input type="checkbox" id="cmail" ${state.hasEmail ? 'checked' : ''}> 이메일 보유만</label>
          <button class="btn btn-sm" id="csearch">검색</button>
          <button class="btn btn-sm btn-danger" id="cdel" disabled>선택 삭제</button>
        </div>
        <div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="callchk"></th><th>업체명</th><th>웹사이트</th><th>업종</th><th>분류</th><th>이메일</th><th>전화번호</th><th>특이사항</th><th>출처</th><th></th></tr></thead>
        <tbody>${d.rows.length ? d.rows.map(c => `<tr><td><input type="checkbox" class="crow" value="${c.id}"></td><td><b>${esc(c.name)}</b></td><td>${c.website ? `<a href="${esc(/^https?:/.test(c.website) ? c.website : 'https://' + c.website)}" target="_blank" rel="noopener" class="ellipsis" style="max-width:200px">${esc(c.website)}</a>` : '-'}</td><td>${esc(c.industry || '-')}</td><td class="small">${esc([c.category_mid, c.category_sub].filter(Boolean).join(' > '))}</td><td>${esc(c.email || '-')}</td><td class="small">${esc(c.phone || '')}</td><td class="small"><span class="ellipsis" style="max-width:180px" title="${esc(c.note)}">${esc(c.note || '')}</span></td><td class="small">${esc(c.platform ? platformName(c.platform) : c.source)}</td><td class="inline"><button class="btn btn-xs" data-edit="${c.id}">수정</button><button class="btn btn-xs btn-danger" data-del="${c.id}">삭제</button></td></tr>`).join('') : '<tr><td colspan="10" class="empty">업체가 없습니다.</td></tr>'}</tbody></table></div>
        <div class="pager"><span>${fmt((state.page - 1) * state.size + 1)}–${fmt(Math.min(state.page * state.size, d.total))} / ${fmt(d.total)}</span><span class="inline"><button class="btn btn-xs" id="cprev" ${state.page <= 1 ? 'disabled' : ''}>이전</button><button class="btn btn-xs" id="cnext" ${state.page * state.size >= d.total ? 'disabled' : ''}>다음</button></span></div>
      </div>`;
      $('#csearch', container).onclick = () => { state.q = $('#cq', container).value; state.industry = $('#cind', container).value; state.platform = $('#cplat', container).value; state.hasEmail = $('#cmail', container).checked ? '1' : ''; state.page = 1; draw(); };
      $('#cq', container).onkeydown = e => { if (e.key === 'Enter') $('#csearch', container).click(); };
      $('#cprev', container).onclick = () => { state.page--; draw(); };
      $('#cnext', container).onclick = () => { state.page++; draw(); };
      const updDel = () => { $('#cdel', container).disabled = !$$('.crow:checked', container).length; };
      $('#callchk', container).onchange = e => { $$('.crow', container).forEach(c => c.checked = e.target.checked); updDel(); };
      $$('.crow', container).forEach(c => c.onchange = updDel);
      $('#cdel', container).onclick = async () => { const ids = $$('.crow:checked', container).map(c => Number(c.value)); if (!(await confirmBox(`${ids.length}건을 삭제할까요?`))) return; await api('/companies/bulk-delete', { method: 'POST', body: { ids } }); toast('삭제했습니다.'); draw(); };
      $$('[data-del]', container).forEach(b => b.onclick = async () => { if (!(await confirmBox('삭제할까요?'))) return; await api('/companies/' + b.dataset.del, { method: 'DELETE' }); draw(); });
      $$('[data-edit]', container).forEach(b => b.onclick = () => companyForm(d.rows.find(r => r.id == b.dataset.edit), draw));
      $('#addCompany', container).onclick = () => companyForm({ industry: state.industry }, draw);
    };
    await draw();
  }

  function companyForm(c = {}, done) {
    const m = modal(`<div class="modal-head"><h3>${c.id ? '업체 수정' : '업체 추가'}</h3><button class="btn btn-xs" data-close>닫기</button></div>
      <form id="cf"><div class="form-row">
        <label class="field"><span>업체명 *</span><input name="name" required value="${esc(c.name || '')}"></label>
        <label class="field"><span>웹사이트</span><input name="website" value="${esc(c.website || '')}"></label>
        <label class="field"><span>이메일</span><input name="email" value="${esc(c.email || '')}"></label>
        <label class="field"><span>전화번호</span><input name="phone" value="${esc(c.phone || '')}"></label></div>
        <div class="form-row" id="cfCat"></div>
        <div class="form-row"><label class="field"><span>플랫폼</span><select name="platform">${opts(META.platforms.map(p => p.key), c.platform || '', '선택').replace(/>([a-z0-9]+)</g, (m2, k) => '>' + platformName(k) + '<')}</select></label></div>
        <label class="field"><span>특이사항</span><textarea name="note" style="min-height:70px">${esc(c.note || '')}</textarea></label>
        <div class="modal-foot"><button class="btn" type="button" data-close>취소</button><button class="btn btn-primary" type="submit">저장</button></div></form>`);
    categorySelects($('#cfCat', m.el), { industry: c.industry, mid: c.category_mid, sub: c.category_sub });
    $('#cf', m.el).onsubmit = async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(e.target).entries());
      try { if (c.id) await api('/companies/' + c.id, { method: 'PUT', body }); else await api('/companies', { method: 'POST', body }); m.close(); toast('저장했습니다.', 'ok'); done && done(); }
      catch (err) { toast(err.message, 'bad'); }
    };
  }

  // =====================================================================
  // 3. 레퍼런스 (레퍼런스 / 뉴스레터 등록·관리)
  // =====================================================================
  const docName = (k) => (k === 'newsletter' ? '뉴스레터' : '가망 광고주 자료');
  routes.references = async (sub) => {
    $('#pageTitle').textContent = '1차 컨택';
    await renderDocuments($('#content'), sub === 'newsletter' ? 'newsletter' : 'reference');
  };

  async function renderDocuments(container, kind = 'reference', fixedIndustry = '') {
    let filter = fixedIndustry;
    const draw = async () => {
      const docs = await api(`/documents?kind=${kind}&industry=${encodeURIComponent(filter)}`);
      container.innerHTML = `
        <div class="tabs"><button class="tab ${kind === 'reference' ? 'active' : ''}" data-k="reference">가망 광고주</button><button class="tab ${kind === 'newsletter' ? 'active' : ''}" data-k="newsletter">뉴스레터 등록</button></div>
        <div class="grid grid-2">
          <div class="card">
            <div class="card-head"><div><h2>${docName(kind)} 등록</h2><div class="sub">${kind === 'newsletter' ? '업종별 뉴스레터 파일을 등록하면 뉴스레터 발송 시 다운로드 링크로 보낼 자료로 선택할 수 있습니다' : '가망 광고주에게 1차 컨택 메일에 다운로드 링크로 넣을 회사소개서 · 레퍼런스(PPT · PDF)를 업종별로 등록합니다'}</div></div></div>
            <form id="docForm">
              <div class="form-row">
                <label class="field"><span>업종 *</span><select name="industry" required>${industryOpts(fixedIndustry)}</select></label>
                <label class="field"><span>제목</span><input name="title" placeholder="비워두면 파일명 사용"></label>
              </div>
              <label class="field"><span>설명 (선택)</span><input name="description" placeholder="예: 2026 상반기 뷰티 업종 성과 레퍼런스"></label>
              <div class="dropzone" id="dzDoc" data-text="PPT · PDF 파일을 끌어다 놓거나 클릭하여 선택 (최대 50MB)"></div>
              <div class="inline mt"><button class="btn btn-primary" type="submit" id="docSubmit" disabled>등록</button><span class="small muted" id="docMsg"></span></div>
            </form>
          </div>
          <div class="card">
            <div class="card-head"><div><h2>${docName(kind)} 목록 <span class="muted small">${docs.length}건</span></h2></div><select class="select" style="width:160px" id="docFilter">${industryOpts(filter, '전체 업종')}</select></div>
            <div class="table-wrap"><table><thead><tr><th>업종</th><th>제목</th><th>파일</th><th class="num">크기</th><th>등록일</th><th></th></tr></thead>
            <tbody>${docs.length ? docs.map(d => `<tr><td>${tag(d.industry, 'info')}</td><td><b>${esc(d.title)}</b>${d.description ? `<div class="small muted">${esc(d.description)}</div>` : ''}</td><td><a href="/api/documents/${d.id}/download" class="small">${esc(d.filename)}</a></td><td class="num small">${(d.size / 1024 / 1024).toFixed(1)}MB</td><td class="small">${dt(d.created_at).slice(0, 10)}</td><td class="inline"><button class="btn btn-xs" data-edit="${d.id}">수정</button><button class="btn btn-xs btn-danger" data-del="${d.id}">삭제</button></td></tr>`).join('') : `<tr><td colspan="6" class="empty">등록된 ${docName(kind)}가 없습니다.</td></tr>`}</tbody></table></div>
          </div>
        </div>`;
      $$('.tab', container).forEach(b => b.onclick = () => { kind = b.dataset.k; draw(); });
      $('#docFilter', container).onchange = e => { filter = e.target.value; draw(); };
      let file = null;
      fileDrop($('#dzDoc', container), f => { file = f; $('#docSubmit', container).disabled = false; }, '.pdf,.ppt,.pptx,.doc,.docx,.xlsx,.png,.jpg,.jpeg,.zip');
      $('#docForm', container).onsubmit = async (e) => {
        e.preventDefault();
        if (!file) return;
        const fd = new FormData(e.target); fd.append('file', file); fd.append('kind', kind);
        $('#docSubmit', container).disabled = true; $('#docMsg', container).textContent = '업로드 중…';
        try { await api('/documents', { method: 'POST', body: fd }); toast('등록했습니다.', 'ok'); draw(); } catch (err) { toast(err.message, 'bad'); $('#docSubmit', container).disabled = false; $('#docMsg', container).textContent = ''; }
      };
      $$('[data-del]', container).forEach(b => b.onclick = async () => { if (!(await confirmBox('삭제할까요? 파일도 함께 삭제됩니다.'))) return; await api('/documents/' + b.dataset.del, { method: 'DELETE' }); draw(); });
      $$('[data-edit]', container).forEach(b => b.onclick = () => {
        const d = docs.find(x => x.id == b.dataset.edit);
        const m = modal(`<div class="modal-head"><h3>${kindName(kind)} 수정</h3><button class="btn btn-xs" data-close>닫기</button></div><form id="ef">
          <label class="field"><span>업종</span><select name="industry">${industryOpts(d.industry)}</select></label>
          <label class="field"><span>제목</span><input name="title" value="${esc(d.title)}"></label>
          <label class="field"><span>설명</span><input name="description" value="${esc(d.description)}"></label>
          <div class="modal-foot"><button class="btn" type="button" data-close>취소</button><button class="btn btn-primary">저장</button></div></form>`);
        $('#ef', m.el).onsubmit = async (e) => { e.preventDefault(); await api('/documents/' + d.id, { method: 'PUT', body: Object.fromEntries(new FormData(e.target).entries()) }); m.close(); draw(); };
      });
    };
    await draw();
  }

  // =====================================================================
  // 4. 메일 발송
  // =====================================================================
  routes.mail = async (sub) => {
    $('#pageTitle').textContent = '메일 발송';
    const tab = ['newsletter', 'history', 'inbox'].includes(sub) ? sub : 'reference';
    $('#content').innerHTML = `<div class="tabs">
      <button class="tab ${tab === 'reference' ? 'active' : ''}" data-t="reference">레퍼런스 발송</button>
      <button class="tab ${tab === 'newsletter' ? 'active' : ''}" data-t="newsletter">뉴스레터 발송</button>
      <button class="tab ${tab === 'history' ? 'active' : ''}" data-t="history">발송내역</button>
      <button class="tab ${tab === 'inbox' ? 'active' : ''}" data-t="inbox">수신함</button></div><div id="mailBody"></div>`;
    $$('.tab').forEach(b => b.onclick = () => { location.hash = '#/mail/' + b.dataset.t; });
    if (tab === 'history') return renderHistory($('#mailBody'));
    if (tab === 'inbox') return renderInbox($('#mailBody'));
    return renderCompose($('#mailBody'), tab);
  };

  const DEFAULT_BODY = {
    reference: `안녕하세요, {{업체명}} 담당자님.\n\n디지털 마케팅 에이전시 위플랫폼입니다.\n콘텐츠 기획과 광고 운영을 한 팀에서 진행하며, {{업종}} 업종에서 실제 성과를 낸 레퍼런스를 아래 링크로 보내드립니다.\n\n현재 운영 중인 광고의 광고 진단을 제안드리니, 관심 있으시면 이 메일에 회신 부탁드립니다.\n\n아래 링크에서 레퍼런스를 확인해 주세요.\n{자료링크}\n\n감사합니다.\n위플랫폼 드림\ncontact@weplatform.kr`,
    newsletter: `안녕하세요, {{업체명}} 담당자님.\n\n위플랫폼이 준비한 {{업종}} 업종 마케팅 뉴스레터를 보내드립니다.\n이번 호에는 2026 온라인 광고 시장 트렌드와 업종별 성과 포인트를 담았습니다.\n\n아래 링크에서 이번 호 뉴스레터를 확인해 주세요.\n{자료링크}\n\n감사합니다.\n위플랫폼 드림`,
  };

  async function renderCompose(container, kind) {
    const docs = await api(`/documents?kind=${kind}`);
    const isNews = kind === 'newsletter';
    const isApi = META.smtp.provider === 'api';
    const quota = isApi ? await api('/mail/quota').catch(() => META.smtp.quota) : null;
    const providerLine = () => {
      if (!isApi) return `발송 계정: ${esc(META.smtp.user || '-')} (${esc(META.smtp.host || '')}:${META.smtp.port || ''})${META.smtp.mode === 'relay' ? ' · 중계 서버 경유' : ''}${META.smtp.dailyLimit ? ` · 하루 ${fmt(META.smtp.dailyLimit)}통까지, 넘는 분량은 다음 날 오전 9시에 이어서 발송` : ''}`;
      if (!quota) return '발송: Brevo + Resend API';
      const part = (name, p) => p && p.configured ? `${name} ${fmt(p.used)}/${fmt(p.limit)}` : `${name} 미설정`;
      return `발송: <b>${esc(META.smtp.fromName || '위플랫폼')} &lt;${esc(META.smtp.from || '')}&gt;</b> · 오늘 ${part('Brevo', quota.brevo)} · ${part('Resend', quota.resend)} · 남은 한도 <b>${fmt(quota.remaining)}</b>건${quota.scheduled ? ` · 예약 대기 ${fmt(quota.scheduled)}건` : ''}${quota.dryRun ? ' · <b style="color:var(--warn,#c47a00)">모의 발송 모드</b>' : ''} — 한도를 넘는 분량은 다음 날 ${quota.startHour}시에 자동 발송`;
    };
    container.innerHTML = `
      ${!META.smtp.configured ? `<div class="note warn">발송 계정이 설정되지 않았습니다. <a href="#/manage/api">관리 › API 관리</a>에서 Brevo · Resend API 키(또는 비상용 Gmail 계정)를 등록해 주세요.</div>` : ''}
      <div class="grid grid-2">
        <div>
          <div class="card">
            <div class="card-head"><div><h2>1. ${kindName(kind)} 선택</h2><div class="sub">업종을 고르면 해당 업종의 ${kindName(kind)}가 표시됩니다</div></div></div>
            <div class="form-row">
              <label class="field"><span>업종</span><select id="mIndustry">${industryOpts('', '업종 선택')}</select></label>
              <label class="field"><span>${kindName(kind)} 자료</span><select id="mDoc"><option value="">자료 없음</option></select>
                <label class="check mt" style="display:block"><input type="checkbox" id="mAttach"> <b>PDF 파일로 첨부</b>해서 보내기 (다운로드 링크 대신)</label>
                <span class="help" id="mAttachHelp">기본은 본문의 {자료링크} 자리에 다운로드 링크를 넣고, 수신자가 링크를 열면 발송내역에 "열람"으로 표시됩니다. 첨부를 켜면 링크 대신 파일이 메일에 붙고(최대 15MB), 열람 표시는 되지 않으며 메일이 커져 발송이 조금 느려집니다.</span></label>
            </div>
          </div>
          <div class="card">
            <div class="card-head"><div><h2>2. 수신 대상</h2><div class="sub">영업정지 리스트는 자동으로 제외됩니다</div></div></div>
            ${isNews ? `
              <label class="check mb"><input type="checkbox" id="mAdv" checked> 등록된 <b>기광고주</b> 전체에게 발송</label><br>
              <label class="check mb"><input type="checkbox" id="mConsent" checked> <b>뉴스레터 수신에 동의한</b> 컨택 업체에게 발송</label><br>
              <label class="check mb"><input type="checkbox" id="mComp"> 선택한 업종의 업체 DB에도 발송 (이메일 보유 업체)</label>` : `
              <label class="check mb"><input type="checkbox" id="mAuto" checked> 업종을 선택하면 <b>업종별 고객 등록</b>에 올린 업체 이메일을 아래 칸에 자동 입력</label><br>
              <label class="check mb"><input type="checkbox" id="mExAdv" checked> 기광고주 제외 (기존 거래 업체는 레퍼런스 발송에서 제외)</label>`}
            <label class="field mt"><span>메일 주소 대량 기입 <span class="tag info" id="mManualCount">0건</span> <span class="small muted" id="mManualWarn" style="font-weight:400"></span></span>
              <textarea id="mManual" style="min-height:220px" placeholder="업종을 선택하면 등록된 업체 이메일이 자동으로 채워집니다.&#10;직접 입력할 때는 한 줄에 한 업체씩:&#10;abc@company.com&#10;업체명 <ceo@brand.co.kr>&#10;업체명, hello@brand.com&#10;업체명 | 담당자 | mkt@brand.com&#10;(엑셀에서 업체명·담당자·이메일 열을 복사해 붙여넣어도 됩니다)"></textarea>
              <span class="help" id="mManualInfo">${isNews ? '추가로 보낼 주소를 직접 입력하거나, "업종 DB에서 불러오기"로 선택한 업종의 등록 이메일을 채울 수 있습니다.' : '업종을 선택하면 그 업종으로 등록된 업체 이메일이 자동으로 들어옵니다. 목록에서 지우거나 직접 추가할 수 있습니다.'}</span></label>
            <div class="inline mb"><button type="button" class="btn btn-sm" id="mLoadDb">업종 DB에서 불러오기</button><button type="button" class="btn btn-sm" id="mClear">비우기</button><a class="btn btn-sm" href="#/manage/customers">업종별 고객 등록으로 이동</a></div>
            <div class="small muted mb">업체명은 본문의 {브랜드명} 자리에 들어갑니다. 담당자명은 줄에 함께 적었거나 업체 DB에 "담당자" 값이 있으면 그 이름이, 없으면 "담당자님"으로 나갑니다.</div>
            <div class="inline"><button class="btn" id="mPreview">대상 미리보기</button><span id="mPreviewMsg" class="small muted"></span></div>
            <div id="mPreviewBox" class="preview-box mt" hidden></div>
          </div>
        </div>
        <div>
          <div class="card">
            <div class="card-head"><div><h2>3. 발송 내용</h2><div class="sub">{담당자명} {브랜드명} {업종} {발송자} 자리에 수신자별 값이 들어갑니다</div></div></div>
            ${isNews ? '' : `<label class="field"><span>본문 양식 (업종별)</span>
              <div class="inline"><select id="mTemplate" class="select" style="width:200px"><option value="">직접 작성</option></select><button type="button" class="btn btn-sm" id="mTplSave" disabled>이 양식으로 저장</button><button type="button" class="btn btn-sm" id="mTplReset" disabled>기본값으로</button></div>
              <span class="help" id="mTplInfo">양식을 고르거나 업종을 선택하면 해당 업종 본문이 채워집니다.</span></label>`}
            <div class="form-row">
              <label class="field"><span>발송자 이름</span><input id="mSender" value="위플랫폼" placeholder="예: 위플랫폼 영업팀 홍길동"></label>
              <label class="field"><span>회신 받을 주소 (선택)</span><input id="mReply" placeholder="비워두면 ${esc(META.smtp.replyTo || META.smtp.from || '')}"></label>
            </div>
            <label class="check mb"><input type="checkbox" id="mAdMark"><span class="lbl">제목 앞에 <b>(광고)</b> 표기 — 광고성 메일 표시가 필요할 때 켭니다. 하단의 발신자 정보 · 수신거부 링크는 항상 자동으로 붙습니다.</span></label>
            <label class="field"><span>제목 *</span><input id="mSubject" value="${isNews ? '[위플랫폼] {{업종}} 업종 마케팅 뉴스레터' : '[위플랫폼] {{업종}} 업종 광고 성과 레퍼런스 및 광고 진단 제안'}"></label>
            <label class="field"><span>본문 *</span><textarea id="mBodyText" style="min-height:260px">${esc(DEFAULT_BODY[kind])}</textarea></label>
            <span class="help" id="mSpamWarn" style="color:#9A6A0C"></span>
            <div class="inline">
              <input class="input" style="width:230px" id="mTestTo" placeholder="테스트 수신 주소">
              <button class="btn" id="mTest">테스트 발송</button>
              <span style="flex:1"></span>
              <label class="check" title="정한 시각에 자동으로 발송합니다"><input type="checkbox" id="mSchedOn"> 예약 발송</label>
              <input class="input" type="datetime-local" id="mSchedAt" style="width:200px" hidden>
              <button class="btn btn-accent" id="mSend">대량 발송 시작</button>
            </div>
            <span class="help" id="mSchedHelp" hidden></span>
            <div class="small muted mt inline">${providerLine()} <button class="btn btn-xs" id="mVerify">발송 연결 테스트</button><span id="mVerifyMsg"></span></div>
          </div>
        </div>
      </div>`;
    const docSel = $('#mDoc', container);
    // 첨부 여부는 마지막 선택을 기억한다 (이 브라우저에서만)
    const attachBox = $('#mAttach', container);
    try { attachBox.checked = localStorage.getItem('wp_attach_file') === '1'; } catch { /* 저장소를 못 쓰는 환경 */ }
    attachBox.onchange = () => { try { localStorage.setItem('wp_attach_file', attachBox.checked ? '1' : '0'); } catch { /* noop */ } };
    const fillDocs = () => { const ind = $('#mIndustry', container).value; const list = docs.filter(d => !ind || d.industry === ind); docSel.innerHTML = '<option value="">자료 없음</option>' + list.map(d => `<option value="${d.id}">[${esc(d.industry)}] ${esc(d.title)} (${esc(d.filename)})</option>`).join(''); if (list.length) docSel.value = list[0].id; };
    fillDocs();

    // ---- 메일 주소 대량 기입: 업종 DB 자동 입력 + 건수 표시 ----
    const manual = $('#mManual', container);
    let autoText = '';       // 마지막으로 자동 입력한 내용 (직접 고쳤는지 판단)
    const countManual = () => {
      const lines = manual.value.split(/[\r\n;]+/).map(l => l.trim()).filter(Boolean);
      const emails = (manual.value.match(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi) || []).map(e => e.toLowerCase());
      const uniq = new Set(emails);
      const noEmail = lines.filter(l => !/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/i.test(l)).length;
      $('#mManualCount', container).textContent = `${fmt(uniq.size)}건`;
      const warn = [];
      if (emails.length > uniq.size) warn.push(`중복 ${fmt(emails.length - uniq.size)}건은 한 번만 발송`);
      if (noEmail) warn.push(`이메일을 찾지 못한 줄 ${fmt(noEmail)}개`);
      $('#mManualWarn', container).textContent = warn.join(' · ');
    };
    manual.addEventListener('input', countManual);
    const loadDb = async (byButton) => {
      const ind = $('#mIndustry', container).value;
      const info = $('#mManualInfo', container);
      if (!ind) { if (byButton) toast('업종을 먼저 선택해 주세요.', 'bad'); return; }
      const edited = manual.value.trim() && manual.value !== autoText;
      if (edited && !(await confirmBox(`직접 입력하거나 고친 주소가 있습니다. "${ind}" 업종 DB의 이메일로 바꿀까요?`))) return;
      try {
        const d = await api('/companies/emails?industry=' + encodeURIComponent(ind));
        autoText = d.rows.map(r => `${r.name} <${r.email}>`).join('\n');
        manual.value = autoText;
        countManual();
        info.innerHTML = d.rows.length
          ? `<b>${esc(ind)}</b> 업종 등록 업체 ${fmt(d.total)}건 중 이메일이 있는 <b>${fmt(d.companies || d.rows.length)}곳의 주소 ${fmt(d.rows.length)}개</b>를 불러왔습니다 (한 업체에 쉼표로 적힌 주소는 모두 포함).${d.noEmail ? ` 이메일이 없는 ${fmt(d.noEmail)}건은 빠졌습니다.` : ''} 영업정지 · 기광고주는 발송 시 자동 제외됩니다.`
          : `<b>${esc(ind)}</b> 업종으로 등록된 이메일이 없습니다${d.total ? ` (업체 ${fmt(d.total)}건은 이메일 없음)` : ''}. <a href="#/manage/customers">관리 › 업종별 고객 등록</a>에서 업체 DB를 올리면 여기에 자동으로 채워집니다.`;
      } catch (e) { toast(e.message, 'bad'); }
    };
    $('#mLoadDb', container).onclick = () => loadDb(true);
    $('#mClear', container).onclick = () => { manual.value = ''; autoText = ''; countManual(); $('#mManualInfo', container).textContent = '주소를 비웠습니다. 업종을 다시 고르거나 "업종 DB에서 불러오기"를 누르면 채워집니다.'; };
    $('#mIndustry', container).onchange = () => { fillDocs(); if (!isNews && $('#mAuto', container).checked) loadDb(false); };
    if (!isNews) $('#mAuto', container).onchange = (e) => { if (e.target.checked && !manual.value.trim()) loadDb(false); };

    if (!isNews && EXT.bindTemplates) await EXT.bindTemplates(container);
    // 업종별 고객 등록 화면에서 "이 업종으로 메일 발송"을 눌러 넘어온 경우 업종을 미리 선택
    let preset = '';
    try { preset = sessionStorage.getItem('wp_mail_industry') || ''; sessionStorage.removeItem('wp_mail_industry'); } catch { /* noop */ }
    if (preset && !isNews && META.industries.includes(preset)) { const sel = $('#mIndustry', container); sel.value = preset; sel.dispatchEvent(new Event('change')); }

    // 받는 쪽 스팸 필터(네이버·Gmail)가 광고로 분류할 때 가장 먼저 보는 표현. 막지는 않고 알려만 준다.
    const SPAM_WORDS = /무료|무상|공짜|0원|1\+1|사은품|증정|특가|할인|파격|반값|최저가|무이자|선착순|한정|최대 ?[○0-9]+ ?%|100%|지금 바로|클릭|!!|대박|당첨|블랙프라이데이/g;
    const spamWords = () => [...new Set(((($('#mSubject', container).value || '') + ' ' + ($('#mBodyText', container).value || '')).match(SPAM_WORDS)) || [])];
    const showSpamWarn = () => { const w = spamWords(); const el = $('#mSpamWarn', container); if (el) el.textContent = w.length ? `스팸 필터가 자주 걸러내는 표현이 있습니다: ${w.join(', ')} — 다른 말로 바꾸면 수신함 도착률이 올라갑니다.` : ''; };
    $('#mSubject', container).oninput = showSpamWarn; $('#mBodyText', container).oninput = showSpamWarn; showSpamWarn();
    const payload = () => ({
      kind, industry: $('#mIndustry', container).value, documentId: docSel.value || null,
      attachFile: !!(docSel.value && $('#mAttach', container).checked),
      includeCompanies: isNews && $('#mComp', container).checked, includeAdvertisers: isNews && $('#mAdv', container).checked,
      includeConsented: isNews && $('#mConsent', container).checked,
      excludeAdvertisers: !isNews && $('#mExAdv', container).checked, manual: $('#mManual', container).value,
      adMark: !!($('#mAdMark', container) && $('#mAdMark', container).checked),
      senderName: $('#mSender', container).value, senderEmail: $('#mReply', container).value.trim(), subject: $('#mSubject', container).value, body: $('#mBodyText', container).value,
      scheduleAt: $('#mSchedOn', container).checked ? $('#mSchedAt', container).value : '',
    });
    // 예약 발송: 기본은 다음 오전 9시 (지금이 9시 전이면 오늘 9시, 지나면 내일 9시)
    const schedOn = $('#mSchedOn', container), schedAt = $('#mSchedAt', container), schedHelp = $('#mSchedHelp', container);
    const pad2 = (n) => String(n).padStart(2, '0');
    const localInput = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const next9 = () => { const d = new Date(); if (d.getHours() >= 9) d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; };
    const syncSched = () => {
      const on = schedOn.checked;
      schedAt.hidden = !on; schedHelp.hidden = !on;
      if (on && !schedAt.value) schedAt.value = localInput(next9());
      schedAt.min = localInput(new Date());
      $('#mSend', container).textContent = on ? '예약 발송 등록' : '대량 발송 시작';
      schedHelp.textContent = on ? '정한 시각이 되면 자동으로 발송합니다. 하루 발송 상한을 넘는 분량은 다음 날 오전 9시에 이어서 나가고, 다 나갈 때까지 매일 반복됩니다. 예약은 발송내역에서 확인할 수 있습니다.' : '';
    };
    schedOn.onchange = syncSched;
    const preview = async () => {
      const p = payload();
      $('#mPreviewMsg', container).textContent = '집계 중…';
      try {
        const r = await api('/mail/preview', { method: 'POST', body: p });
        $('#mPreviewMsg', container).textContent = '';
        const box = $('#mPreviewBox', container); box.hidden = false;
        box.innerHTML = `<div class="stat-line"><span>대상 <b>${fmt(r.total)}</b></span><span style="color:var(--ok)">발송 가능 <b>${fmt(r.ok)}</b></span><span style="color:var(--bad)">제외 <b>${fmt(r.excluded)}</b></span><span class="muted">중복 ${fmt(r.duplicated)} · 형식오류 ${fmt(r.invalid)}</span></div>
          ${r.excludedSample.length ? `<details class="mt"><summary class="small">제외 대상 보기 (${r.excluded}건 중 ${r.excludedSample.length})</summary><table class="mt"><tbody>${r.excludedSample.map(x => `<tr><td>${esc(x.name || '-')}</td><td>${esc(x.email)}</td><td>${tag(x.reason, 'warn')}</td></tr>`).join('')}</tbody></table></details>` : ''}
          ${r.sample.length ? `<details class="mt"><summary class="small">발송 대상 샘플 (${r.sample.length})</summary><table class="mt"><tbody>${r.sample.map(x => `<tr><td>${esc(x.name || '-')}</td><td>${esc(x.email)}</td><td class="small muted">${esc(x.industry || '')}</td></tr>`).join('')}</tbody></table></details>` : ''}`;
        return r;
      } catch (e) { $('#mPreviewMsg', container).textContent = ''; toast(e.message, 'bad'); }
    };
    $('#mPreview', container).onclick = preview;
    $('#mVerify', container).onclick = async () => {
      const msg = $('#mVerifyMsg', container); msg.textContent = '확인 중…'; msg.style.color = '';
      try { const r = await api('/mail/smtp/verify', { method: 'POST', body: {} }); msg.textContent = r.dryRun ? '모의 발송 모드 (실제로 보내지 않음)' : '연결·인증 성공' + (r.brevo ? ' · Brevo' : '') + (r.resend ? ' · Resend' : '') + (r.warnings && r.warnings.length ? ' · 경고: ' + r.warnings.join(' / ') : ''); msg.style.color = r.warnings && r.warnings.length ? 'var(--warn,#c47a00)' : 'var(--ok)'; }
      catch (e) { msg.textContent = '실패: ' + e.message; msg.style.color = 'var(--bad)'; }
    };
    $('#mTest', container).onclick = async () => {
      const to = $('#mTestTo', container).value.trim(); if (!to) return toast('테스트 수신 주소를 입력해 주세요.', 'bad');
      const p = payload();
      $('#mTest', container).disabled = true;
      try { const r = await api('/mail/test', { method: 'POST', body: { to, subject: p.subject, body: p.body, documentId: p.documentId, attachFile: p.attachFile, senderName: p.senderName, adMark: p.adMark } }); toast(`테스트 메일을 보냈습니다.${r.provider ? ' (' + providerName(r.provider) + ')' : ''}${r.attached ? ' · PDF 첨부' : ''}${r.fallback ? ' — Brevo가 거절해 Resend로 보냈습니다: ' + r.fallback : ''}`, r.fallback ? 'warn' : 'ok'); } catch (e) { toast(e.message, 'bad'); }
      $('#mTest', container).disabled = false;
    };
    $('#mSend', container).onclick = async () => {
      const p = payload();
      if (!p.subject.trim()) return toast('제목을 입력해 주세요.', 'bad');
      const r = await preview(); if (!r) return;
      if (!r.ok) return toast('발송 가능한 대상이 없습니다.', 'bad');
      if (p.scheduleAt && new Date(p.scheduleAt) <= new Date()) return toast('예약 시각은 지금보다 뒤로 정해 주세요.', 'bad');
      const qn = await api('/mail/quota').catch(() => null);
      const over = isApi && qn && qn.limit ? Math.max(0, r.ok - qn.remaining) : 0;
      const gm = !isApi && qn && qn.gmail ? qn.gmail : null;
      // Gmail: 최근 24시간 상한을 넘는 분량은 자리가 나는 대로 이어서 (예약 발송이면 그때 보낸 양을 알 수 없으니 상한만 안내)
      const gRoom = gm ? Math.max(0, gm.limit - (p.scheduleAt ? 0 : gm.sentToday)) : Infinity;
      const gOver = gm ? Math.max(0, r.ok - gRoom) : 0;
      const when = p.scheduleAt ? p.scheduleAt.replace('T', ' ') : '';
      const sw = spamWords();
      const lines = [
        p.scheduleAt ? `${fmt(r.ok)}건을 ${when}에 발송하도록 예약합니다. (제외 ${fmt(r.excluded)}건)` : `${fmt(r.ok)}건을 발송합니다. 진행할까요? (제외 ${fmt(r.excluded)}건)`,
        sw.length ? `스팸 필터가 자주 걸러내는 표현(${sw.join(', ')})이 있습니다.` : '',
        over ? `오늘 남은 한도가 ${fmt(qn.remaining)}건이라 ${fmt(over)}건은 다음 날 ${qn.startHour}시에 자동 발송됩니다.` : '',
        gOver ? `${gm.provider === 'hiworks' ? '하이웍스' : 'Gmail'} 하루 상한 ${fmt(gm.limit)}통${p.scheduleAt ? '' : `(최근 24시간 ${fmt(gm.sentToday)}통 보냄)`}을 넘는 ${fmt(gOver)}건은 다음 날 오전 ${qn.startHour || 9}시부터 하루 ${fmt(gm.limit)}통씩 이어서 발송됩니다.` : '',
      ].filter(Boolean);
      if (!(await confirmBox(lines.join('\n')))) return;
      $('#mSend', container).disabled = true;
      try { const res = await api('/mail/send', { method: 'POST', body: p }); toast(res.scheduleAt ? `${fmt(res.total)}건을 ${dt(res.scheduleAt)}에 발송하도록 예약했습니다.` : `발송을 시작했습니다. (${fmt(res.total)}건${over || gOver ? ` · ${fmt(Math.min(over || gOver, res.total))}건은 다음 날 예약` : ''})`, 'ok'); location.hash = '#/mail/history'; }
      catch (e) { toast(e.message, 'bad'); $('#mSend', container).disabled = false; }
    };
  }

  // 수신함: 발송 계정의 받은편지함에서 읽은 메일 (회신 · 문의 · 반송 자동 반영)
  async function renderInbox(container) {
    const state = { kind: '', q: '', page: 1, size: 50 };
    const kindTag = (k) => ({ reply: tag('회신', 'ok'), inquiry: tag('문의', 'info'), bounce: tag('반송', 'bad'), other: tag('기타') }[k] || tag(k));
    const draw = async () => {
      const d = await api(`/inbox?kind=${state.kind}&q=${encodeURIComponent(state.q)}&page=${state.page}&size=${state.size}`);
      const st = d.status;
      const failed = /^실패/.test(st.lastResult || '');
      container.innerHTML = `
        <div class="note ${failed ? 'warn' : ''}"><b>${esc(st.user || '수신 계정 미설정')}</b> 받은편지함을 ${st.pollMinutes > 0 ? `${st.pollMinutes}분마다 자동으로` : '수동으로만'} 확인합니다 (${esc(st.host)}:${st.port}).
          ${st.storeAll ? '받은 메일을 모두 기록합니다. ' : `발송한 업체의 회신·반송과 <b>${esc(st.inquiryTo || '공식 주소')}</b>로 온 문의만 기록하고, 받은편지함의 다른 메일은 저장하지 않습니다. `}발송한 업체가 회신하면 발송내역의 회신 상태가 <b>회신</b>으로 바뀌고, 공식 주소로 온 문의와 함께 <a href="#/manage/inquiries">고객 관리</a>에 신규 건으로 등록됩니다. 반송 메일은 해당 발송 건을 실패로 표시합니다.<br>
          <span class="small">마지막 확인: ${esc(st.lastCheck || '없음')} · ${esc(st.lastResult || '아직 확인하지 않았습니다.')}</span>
          ${failed ? '<div class="small" style="margin-top:4px">계정/비밀번호는 <a href="#/manage/api">관리 › API 관리</a>에서 수정할 수 있습니다.</div>' : ''}</div>
        <div class="grid grid-4 mb">
          <div class="kpi"><div class="label">회신</div><div class="value" style="color:var(--ok)">${fmt(d.counts.reply)}</div></div>
          <div class="kpi"><div class="label">문의</div><div class="value" style="color:var(--accent-2, #1c8fd1)">${fmt(d.counts.inquiry)}</div></div>
          <div class="kpi"><div class="label">반송</div><div class="value" style="color:var(--bad)">${fmt(d.counts.bounce)}</div></div>
          <div class="kpi"><div class="label">기타 수신</div><div class="value">${fmt(d.counts.other)}</div></div>
          <div class="kpi"><div class="label">수신 확인</div><div class="value" style="font-size:14px;margin-top:10px"><button class="btn btn-sm btn-primary" id="ibFetch">지금 수신 확인</button></div></div>
        </div>
        <div class="card">
          <div class="card-head"><h2>수신 메일 <span class="muted small">총 ${fmt(d.total)}건</span></h2>
            <div class="inline"><select class="select" id="ibKind" style="width:120px"><option value="">전체</option><option value="reply" ${state.kind === 'reply' ? 'selected' : ''}>회신</option><option value="inquiry" ${state.kind === 'inquiry' ? 'selected' : ''}>문의</option><option value="bounce" ${state.kind === 'bounce' ? 'selected' : ''}>반송</option><option value="other" ${state.kind === 'other' ? 'selected' : ''}>기타</option></select>
            <input class="input" id="ibQ" style="width:200px" placeholder="보낸사람/제목 검색" value="${esc(state.q)}"><button class="btn btn-sm" id="ibSearch">검색</button></div></div>
          <div class="table-wrap"><table><thead><tr><th>수신일시</th><th>구분</th><th>보낸사람</th><th>업체</th><th>제목</th><th>내용</th><th></th></tr></thead>
          <tbody>${d.rows.length ? d.rows.map(r => `<tr><td class="small">${dt(r.received_at)}</td><td>${kindTag(r.kind)}</td><td class="small"><b>${esc(r.from_name || '')}</b><br>${esc(r.from_email)}</td><td>${esc(r.company_name || '-')}</td><td><span class="ellipsis" style="max-width:240px" title="${esc(r.subject)}">${esc(r.subject)}</span></td><td class="small"><span class="ellipsis" style="max-width:300px" title="${esc(r.snippet)}">${esc(r.snippet)}</span></td><td class="inline">${r.campaign_id ? `<button class="btn btn-xs" data-camp="${r.campaign_id}">발송내역</button>` : ''}<button class="btn btn-xs btn-danger" data-del="${r.id}">삭제</button></td></tr>`).join('') : '<tr><td colspan="7" class="empty">수신된 메일이 없습니다. "지금 수신 확인"을 눌러 보세요.</td></tr>'}</tbody></table></div>
          <div class="pager"><span>${fmt(d.total ? (state.page - 1) * state.size + 1 : 0)}–${fmt(Math.min(state.page * state.size, d.total))} / ${fmt(d.total)}</span><span class="inline"><button class="btn btn-xs" id="ibPrev" ${state.page <= 1 ? 'disabled' : ''}>이전</button><button class="btn btn-xs" id="ibNext" ${state.page * state.size >= d.total ? 'disabled' : ''}>다음</button></span></div>
        </div>`;
      $('#ibFetch', container).onclick = async () => {
        const b = $('#ibFetch', container); b.disabled = true; b.textContent = '확인 중…';
        try { const r = await api('/inbox/fetch', { method: 'POST', body: {} }); toast(r.skipped ? r.message : `새 메일 ${r.fetched}통 (회신 ${r.replies}, 문의 ${r.inquiries || 0}, 반송 ${r.bounces})`, 'ok'); } catch (e) { toast(e.message, 'bad'); }
        draw();
      };
      $('#ibSearch', container).onclick = () => { state.kind = $('#ibKind', container).value; state.q = $('#ibQ', container).value; state.page = 1; draw(); };
      $('#ibKind', container).onchange = () => $('#ibSearch', container).click();
      $('#ibQ', container).onkeydown = e => { if (e.key === 'Enter') $('#ibSearch', container).click(); };
      $('#ibPrev', container).onclick = () => { state.page--; draw(); };
      $('#ibNext', container).onclick = () => { state.page++; draw(); };
      $$('[data-camp]', container).forEach(b => b.onclick = () => openCampaign(b.dataset.camp, draw));
      $$('[data-del]', container).forEach(b => b.onclick = async () => { await api('/inbox/' + b.dataset.del, { method: 'DELETE' }); draw(); });
    };
    await draw();
  }

  async function renderHistory(container) {
    let kind = '';
    const draw = async () => {
      const list = await api(`/mail/campaigns?kind=${kind}`);
      container.innerHTML = `<div class="card">
        <div class="card-head"><div><h2>발송내역</h2><div class="sub">캠페인을 클릭하면 건별 발송 결과와 회신 상태를 관리할 수 있습니다</div></div>
          <div class="inline"><select class="select" id="hKind" style="width:140px"><option value="">전체</option><option value="reference" ${kind === 'reference' ? 'selected' : ''}>레퍼런스</option><option value="newsletter" ${kind === 'newsletter' ? 'selected' : ''}>뉴스레터</option></select><button class="btn btn-sm" id="hRefresh">새로고침</button></div></div>
        <div class="table-wrap"><table><thead><tr><th>일시</th><th>구분</th><th>업종</th><th>제목</th><th>자료</th><th>발송자</th><th class="num">대상</th><th class="num">발송</th><th class="num">실패</th><th class="num">제외</th><th>진행</th><th>상태</th><th></th></tr></thead>
        <tbody>${list.length ? list.map(c => `<tr style="cursor:pointer" data-open="${c.id}"><td class="small">${dt(c.created_at)}</td><td>${tag(kindName(c.kind), c.kind === 'newsletter' ? 'info' : 'dark')}</td><td>${esc(c.industry || '-')}</td><td><span class="ellipsis" style="max-width:240px">${esc(c.subject)}</span></td><td class="small"><span class="ellipsis" style="max-width:160px">${esc(c.document_title || '-')}</span>${c.attach_file ? ' <span class="tag info">첨부</span>' : ''}</td><td class="small">${esc(c.sender_name)}</td><td class="num">${c.total}</td><td class="num">${c.sent}</td><td class="num">${c.failed}</td><td class="num">${c.skipped}</td><td style="width:110px"><div class="progress"><i style="width:${c.total ? (c.sent + c.failed) / c.total * 100 : 100}%"></i></div></td><td>${statusTag(c.status)}${c.status === 'scheduled' && c.scheduled_at ? `<div class="small muted">${dt(c.scheduled_at)}</div>` : ''}${c.error ? `<div class="small" style="color:var(--bad)">${esc(c.error)}</div>` : ''}</td><td class="inline">${c.status === 'scheduled' || c.status === 'held' ? `<button class="btn btn-xs btn-accent" data-runnow="${c.id}" title="예약된 건을 지금 보냅니다 (하루 상한을 넘는 건은 다음 날 오전 9시부터)">예약 건 지금 발송</button><button class="btn btn-xs" data-resched="${c.id}" title="예약된 건을 보낼 시각을 바꿉니다">예약 시각 변경</button>` : ''}<a class="btn btn-xs" href="/api/mail/campaigns/${c.id}/export" onclick="event.stopPropagation()">엑셀</a><button class="btn btn-xs btn-danger" data-delc="${c.id}">삭제</button></td></tr>`).join('') : '<tr><td colspan="13" class="empty">발송 내역이 없습니다.</td></tr>'}</tbody></table></div></div>`;
      $('#hKind', container).onchange = e => { kind = e.target.value; draw(); };
      $('#hRefresh', container).onclick = draw;
      $$('[data-open]', container).forEach(tr => tr.onclick = () => openCampaign(tr.dataset.open, draw));
      $$('[data-runnow]', container).forEach(b => b.onclick = async (e) => { e.stopPropagation(); await runScheduledNow(Number(b.dataset.runnow), draw); });
      $$('[data-resched]', container).forEach(b => b.onclick = async (e) => { e.stopPropagation(); await promptReschedule(Number(b.dataset.resched), draw); });
      $$('[data-delc]', container).forEach(b => b.onclick = async (e) => { e.stopPropagation(); if (!(await confirmBox('이 발송내역을 삭제할까요?'))) return; await api('/mail/campaigns/' + b.dataset.delc, { method: 'DELETE' }); draw(); });
      if (list.some(c => c.status === 'sending' || c.status === 'queued')) { if (!pollTimer) pollTimer = setInterval(draw, 4000); } else if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };
    await draw();
  }

  // 예약 건 지금 발송 (목록·상세 공통). 하루 상한을 넘는 건은 다음 날 오전 9시로 다시 예약된다
  async function runScheduledNow(id, onChange) {
    if (!(await confirmBox('예약된 건을 지금 보낼까요?\n하루 상한을 넘거나 Gmail이 막은 건은 다음 날 오전 9시로 다시 예약됩니다.'))) return false;
    try { const r = await api(`/mail/campaigns/${id}/run-now`, { method: 'POST' }); toast(`예약 ${fmt(r.queued)}건 발송을 시작했습니다.`, 'ok'); onChange && onChange(); return true; }
    catch (e) { toast(e.message, 'bad'); return false; }
  }
  // 예약 시각 변경 (목록·상세 공통). 기본값: 다음 오전 9시
  async function promptReschedule(id, onChange) {
    const d = new Date(); if (d.getHours() >= 9) d.setDate(d.getDate() + 1);
    const p = (n) => String(n).padStart(2, '0');
    const def = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} 09:00`;
    const when = window.prompt('예약된 건을 보낼 시각 (YYYY-MM-DD HH:mm)\n하루 상한을 넘는 건은 다음 날 오전 9시부터 이어서 나갑니다.', def);
    if (!when) return false;
    try { const r = await api(`/mail/campaigns/${id}/reschedule`, { method: 'POST', body: { when } }); toast(`${fmt(r.scheduled)}건을 ${r.scheduledAt.slice(0, 16)}에 보내도록 예약했습니다.`, 'ok'); onChange && onChange(); return true; }
    catch (e) { toast(e.message, 'bad'); return false; }
  }

  async function openCampaign(id, onChange) {
    const { campaign: c, sends, gmailSentToday } = await api('/mail/campaigns/' + id);
    const nSched = sends.filter(s => s.status === 'scheduled').length;
    const nWait = c.status !== 'sending' ? sends.filter(s => s.status === 'scheduled' || s.status === 'held').length : 0;   // 예약(예전 '보류' 포함)
    // 오류로 멈춘 뒤 남은 대기 건 · 다시 보내도 되는 실패 건 (반송·수신거부는 제외)
    const nQueued = c.status !== 'sending' && c.status !== 'queued' ? sends.filter(s => s.status === 'queued').length : 0;
    const nRetry = sends.filter(s => s.status === 'failed' && !/^반송|수신거부/.test(s.error || '') && !s.unsubscribed_at).length;
    const nDeliv = sends.filter(s => s.delivered_at).length, nOpen = sends.filter(s => s.doc_opens > 0).length, nUnsub = sends.filter(s => s.unsubscribed_at).length;
    // 아직 안 나간 건(예약·대기)이 있으면 첨부할 자료를 바꿀 수 있다 (이미 보낸 건은 그대로)
    const nUnsent = sends.filter(s => s.status === 'scheduled' || s.status === 'queued' || s.status === 'held').length;
    const docs = nUnsent && c.status !== 'sending' ? await api('/documents').then(d => d.rows || d).catch(() => []) : [];
    const attachRow = nUnsent && c.status !== 'sending' ? `<div class="inline mb"><span class="small muted">안 나간 ${fmt(nUnsent)}건에 첨부할 자료:</span><select class="select btn-xs" id="attDoc" style="width:auto;padding:4px 6px"><option value="">첨부 없음</option>${docs.map(d => `<option value="${d.id}" ${c.attach_file && c.document_id === d.id ? 'selected' : ''}>${esc(d.industry || '')} · ${esc(d.title)} (${esc(d.filename || '')})</option>`).join('')}</select><span class="small muted">이미 보낸 건은 바뀌지 않습니다.</span></div>` : '';
    const m = modal(`<div class="modal-head"><div><h3>${esc(c.subject)}</h3><div class="small muted">${dt(c.created_at)} · ${kindName(c.kind)} · ${esc(c.industry || '-')} · 자료 ${esc(c.document_title || '없음')}${c.attach_file ? ' (파일 첨부)' : ''} · 발송자 ${esc(c.sender_name)}${c.ad_mark ? ' · (광고) 표기' : ''}</div></div><button class="btn btn-xs" data-close>닫기</button></div>
      <div class="stat-line mb"><span>대상 <b>${c.total}</b></span><span style="color:var(--ok)">발송 <b>${c.sent}</b></span><span style="color:var(--bad)">실패 <b>${c.failed}</b></span><span class="muted">제외 ${c.skipped}</span>${nSched ? `<span style="color:var(--accent-2,#1c8fd1)">예약 <b>${nSched}</b></span>` : ''}<span>${statusTag(c.status)}</span>
        <span class="muted small" title="발송사 웹훅·자료 링크로 확인된 값">전달확인 ${nDeliv} · 자료열람 ${nOpen}${nUnsub ? ` · 수신거부 ${nUnsub}` : ''}</span>
        <span style="flex:1"></span>${nWait ? `<button class="btn btn-xs" id="resched" title="예약된 건을 보낼 시각을 바꿉니다 (하루 상한을 넘는 건은 다음 날 오전 9시부터 이어서)">예약 시각 변경</button>` : ''}${nWait ? `<button class="btn btn-xs" id="runNow" title="예약된 건을 지금 보냅니다 (하루 상한을 넘는 건은 다음 날 오전 9시부터)">예약 ${fmt(nWait)}건 지금 발송</button>` : ''}${nQueued ? `<button class="btn btn-xs btn-accent" id="resume" title="멈추기 전 대기 중이던 건만 이어서 보냅니다">남은 ${nQueued}건 이어 보내기</button>` : ''}${nRetry ? `<button class="btn btn-xs" id="retry" title="반송·수신거부 건은 다시 보내지 않습니다">실패 ${nRetry}건 재발송</button>` : ''}<a class="btn btn-xs" href="/api/mail/campaigns/${c.id}/export">엑셀 다운로드</a></div>
      ${attachRow}<div class="inline mb"><span class="small muted">선택 항목 회신상태 일괄 변경:</span>${['회신', '관심', '미팅', '거절', '미응답'].map(s => `<button class="btn btn-xs" data-bulk="${s}">${s}</button>`).join('')}</div>
      <div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="sAll"></th><th>업체명</th><th>이메일</th><th>업종</th><th>발송</th><th>발송사</th><th>확인</th><th>회신상태</th><th>메모</th><th title="뉴스레터 수신 동의">뉴스레터</th><th>발송시각</th></tr></thead>
      <tbody>${sends.map(s => `<tr><td><input type="checkbox" class="srow" value="${s.id}" ${s.status !== 'sent' ? 'disabled' : ''}></td><td>${esc(s.company_name || '-')}</td><td class="small">${esc(s.email)}</td><td class="small">${esc(s.industry || '')}</td><td>${statusTag(s.status)}${s.error ? `<div class="small muted" title="${esc(s.error)}">${esc(s.error.slice(0, 40))}</div>` : ''}</td>
        <td class="small">${s.provider ? providerName(s.provider) : '-'}</td>
        <td class="small">${s.unsubscribed_at ? tag('수신거부', 'bad') : s.delivered_at ? tag('전달', 'ok') : ''}${s.doc_opens ? ` <span title="자료 링크 열람 ${s.doc_opens}회 · 마지막 ${esc(s.opened_at || '')}">열람 ${s.doc_opens}</span>` : ''}</td>
        <td>${s.status === 'sent' ? `<select class="select btn-xs" data-reply="${s.id}" style="width:auto;padding:4px 6px">${['미응답', '회신', '관심', '미팅', '거절'].map(v => `<option ${v === s.reply_status ? 'selected' : ''}>${v}</option>`).join('')}</select>` : '-'}</td>
        <td>${s.status === 'sent' ? `<input class="input" data-memo="${s.id}" value="${esc(s.reply_memo || '')}" placeholder="메모" style="padding:4px 6px;width:140px">` : ''}</td><td class="center">${s.status === 'sent' ? `<input type="checkbox" data-consent="${s.id}" ${s.newsletter_consent ? 'checked' : ''} title="뉴스레터 수신 동의">` : ''}</td><td class="small">${s.status === 'scheduled' ? `예약 ${dt(s.scheduled_at)}` : dt(s.sent_at)}</td></tr>`).join('')}</tbody></table></div>
      <div class="small muted mt">회신 상태를 바꾸면 바로 저장되며 대시보드 성과에 반영됩니다.</div>`, { wide: true });
    $$('[data-reply]', m.el).forEach(sel => sel.onchange = async () => { await api('/mail/sends/' + sel.dataset.reply, { method: 'PUT', body: { reply_status: sel.value, reply_memo: $(`[data-memo="${sel.dataset.reply}"]`, m.el).value } }); toast('저장됨', 'ok'); });
    $$('[data-memo]', m.el).forEach(inp => inp.onchange = async () => { await api('/mail/sends/' + inp.dataset.memo, { method: 'PUT', body: { reply_status: $(`[data-reply="${inp.dataset.memo}"]`, m.el).value, reply_memo: inp.value } }); toast('저장됨', 'ok'); });
    $$('[data-consent]', m.el).forEach(cb => cb.onchange = async () => { await api('/sales/sends/' + cb.dataset.consent, { method: 'PUT', body: { newsletter_consent: cb.checked } }); toast(cb.checked ? '뉴스레터 수신 동의로 표시' : '수신 동의 해제', 'ok'); });
    $('#sAll', m.el).onchange = e => $$('.srow:not(:disabled)', m.el).forEach(c => c.checked = e.target.checked);
    $$('[data-bulk]', m.el).forEach(b => b.onclick = async () => { const ids = $$('.srow:checked', m.el).map(c => Number(c.value)); if (!ids.length) return toast('항목을 선택해 주세요.', 'bad'); await api('/mail/sends/bulk-status', { method: 'POST', body: { ids, reply_status: b.dataset.bulk } }); toast(`${ids.length}건 변경`, 'ok'); m.close(); openCampaign(id, onChange); });
    const ad = $('#attDoc', m.el); if (ad) ad.onchange = async () => {
      try { await api(`/mail/campaigns/${id}/attach`, { method: 'POST', body: { documentId: ad.value ? Number(ad.value) : null } }); toast(ad.value ? '남은 건은 선택한 자료를 파일로 첨부해 보냅니다.' : '남은 건은 첨부 없이 보냅니다.', 'ok'); m.close(); openCampaign(id, onChange); onChange && onChange(); }
      catch (e) { toast(e.message, 'bad'); }
    };
    const rsc = $('#resched', m.el); if (rsc) rsc.onclick = async () => { if (await promptReschedule(id, onChange)) m.close(); };
    const rn = $('#runNow', m.el); if (rn) rn.onclick = async () => { if (await runScheduledNow(id, onChange)) m.close(); };
    const r = $('#retry', m.el); if (r) r.onclick = async () => { await api(`/mail/campaigns/${id}/retry`, { method: 'POST' }); toast('재발송을 시작했습니다.', 'ok'); m.close(); onChange && onChange(); };
    const rs = $('#resume', m.el); if (rs) rs.onclick = async () => {
      const gmail = META.smtp && META.smtp.provider === 'gmail';
      const total = (gmailSentToday || 0) + nQueued;
      const warn = gmail ? `\n\n최근 24시간 동안 Gmail로 ${fmt(gmailSentToday || 0)}통을 보냈습니다. 상한을 넘는 건은 자동으로 예약돼 자리가 나는 대로 나갑니다.` : '';
      if (!(await confirmBox(`남은 대기 ${fmt(nQueued)}건을 이어서 보낼까요?${warn}`))) return;
      try { await api(`/mail/campaigns/${id}/resume`, { method: 'POST' }); toast('이어 보내기를 시작했습니다.', 'ok'); m.close(); onChange && onChange(); } catch (e) { toast(e.message, 'bad'); }
    };
  }

  // =====================================================================
  // 5. 관리
  // =====================================================================
  routes.manage = async (sub = 'blocked') => {
    const titles = { blocked: '영업정지 리스트', advertisers: '기광고주', customers: '업종별 고객 등록', references: '업종별 레퍼런스 등록', inquiries: '고객 관리', api: 'API 관리' };
    $('#pageTitle').textContent = '관리 · ' + (titles[sub] || '');
    const c = $('#content');
    if (sub === 'blocked') return renderBlocked(c);
    if (sub === 'advertisers') return renderAdvertisers(c);
    if (sub === 'customers') return renderCustomers(c);
    if (sub === 'references') return renderManageReferences(c);
    if (sub === 'inquiries') return renderInquiries(c);
    if (sub === 'api') return (EXT.renderApiSettings || renderApiSettings)(c);
    return renderBlocked(c);
  };

  // API / 연동 설정 화면은 sales.js(EXT.renderApiSettings)에 있다
  async function renderApiSettings(container) {
    container.innerHTML = '<div class="card"><div class="error-text">설정 화면을 불러오지 못했습니다. 페이지를 새로고침해 주세요.</div></div>';
  }

  async function renderBlocked(container) {
    const state = { q: '', page: 1, size: 100 };
    const draw = async () => {
      const d = await api(`/blocked?q=${encodeURIComponent(state.q)}&page=${state.page}&size=${state.size}`);
      container.innerHTML = `
        <div class="note">영업정지 리스트에 등록된 업체는 <b>대량 메일 발송 시 자동으로 제외</b>됩니다. 업체명 · 웹사이트 도메인 · 이메일(및 이메일 도메인) 기준으로 매칭합니다.</div>
        <div class="grid grid-3">
          <div class="card">
            <div class="card-head"><h2>직접 추가</h2></div>
            <form id="bf"><label class="field"><span>업체명 *</span><input name="name" required></label><label class="field"><span>웹사이트</span><input name="website" placeholder="https://..."></label><label class="field"><span>이메일</span><input name="email"></label><label class="field"><span>사유</span><input name="reason" placeholder="예: 수신거부 요청"></label><button class="btn btn-primary btn-block">추가</button></form>
          </div>
          <div class="card">
            <div class="card-head"><h2>엑셀로 추가</h2></div>
            <div class="dropzone" id="dzBlocked" data-text="업체명 · 웹사이트 · 이메일 컬럼이 있는 엑셀"></div>
            <button class="btn btn-block mt" id="bUpload" disabled>업로드</button>
          </div>
          <div class="card">
            <div class="card-head"><h2>구글 시트 동기화</h2></div>
            <p class="small muted">기존 영업금지리스트 시트에서 새 항목을 가져옵니다. 시트 공유가 "링크가 있는 모든 사용자"여야 합니다.</p>
            <a class="small" href="https://docs.google.com/spreadsheets/d/1HiPS_shPYzOQsdku3aeCy4DJDQwFNHgNkHyZdU12xy8/edit?gid=1264666892" target="_blank" rel="noopener">시트 열기 ↗</a>
            <button class="btn btn-block mt" id="bSync">시트에서 가져오기</button><div class="small muted mt" id="bSyncMsg"></div>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>영업정지 리스트 <span class="muted small">총 ${fmt(d.total)}건</span></h2><div class="inline"><input class="input" style="width:220px" id="bq" value="${esc(state.q)}" placeholder="업체명/사이트/이메일 검색"><button class="btn btn-sm" id="bsearch">검색</button><button class="btn btn-sm btn-danger" id="bdel" disabled>선택 삭제</button></div></div>
          <div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="ball"></th><th>업체명</th><th>웹사이트</th><th>이메일</th><th>전화</th><th>사유</th><th>등록일</th><th></th></tr></thead>
          <tbody>${d.rows.length ? d.rows.map(r => `<tr><td><input type="checkbox" class="brow" value="${r.id}"></td><td><b>${esc(r.name)}</b></td><td class="small"><span class="ellipsis" style="max-width:220px" title="${esc(r.website)}">${esc(r.website)}</span></td><td class="small">${esc(r.email)}</td><td class="small">${esc(r.phone)}</td><td class="small">${esc(r.reason)}</td><td class="small">${esc(r.registered_at || dt(r.created_at).slice(0, 10))}</td><td><button class="btn btn-xs btn-danger" data-del="${r.id}">제거</button></td></tr>`).join('') : '<tr><td colspan="8" class="empty">없음</td></tr>'}</tbody></table></div>
          <div class="pager"><span>${fmt((state.page - 1) * state.size + 1)}–${fmt(Math.min(state.page * state.size, d.total))} / ${fmt(d.total)}</span><span class="inline"><button class="btn btn-xs" id="bprev" ${state.page <= 1 ? 'disabled' : ''}>이전</button><button class="btn btn-xs" id="bnext" ${state.page * state.size >= d.total ? 'disabled' : ''}>다음</button></span></div>
        </div>`;
      $('#bf', container).onsubmit = async (e) => { e.preventDefault(); try { await api('/blocked', { method: 'POST', body: Object.fromEntries(new FormData(e.target).entries()) }); toast('추가했습니다.', 'ok'); draw(); } catch (err) { toast(err.message, 'bad'); } };
      let file = null; fileDrop($('#dzBlocked', container), f => { file = f; $('#bUpload', container).disabled = false; });
      $('#bUpload', container).onclick = async () => { const fd = new FormData(); fd.append('file', file); try { const r = await api('/blocked/import', { method: 'POST', body: fd }); toast(`${fmt(r.added)}건 추가 (파일 ${fmt(r.parsed)}행${r.skipped ? ` · 이미 등록된 ${fmt(r.skipped)}건 제외` : ''})`, 'ok'); draw(); } catch (e) { toast(e.message, 'bad'); } };
      $('#bSync', container).onclick = async () => { $('#bSyncMsg', container).textContent = '가져오는 중…'; try { const r = await api('/blocked/sync-sheet', { method: 'POST', body: {} }); $('#bSyncMsg', container).textContent = `시트 ${fmt(r.fetched)}행 → 신규 ${fmt(r.added)}건 추가`; draw(); } catch (e) { $('#bSyncMsg', container).textContent = e.message; } };
      $('#bsearch', container).onclick = () => { state.q = $('#bq', container).value; state.page = 1; draw(); };
      $('#bq', container).onkeydown = e => { if (e.key === 'Enter') $('#bsearch', container).click(); };
      $('#bprev', container).onclick = () => { state.page--; draw(); }; $('#bnext', container).onclick = () => { state.page++; draw(); };
      $('#ball', container).onchange = e => { $$('.brow', container).forEach(c => c.checked = e.target.checked); $('#bdel', container).disabled = !e.target.checked; };
      $$('.brow', container).forEach(c => c.onchange = () => { $('#bdel', container).disabled = !$$('.brow:checked', container).length; });
      $('#bdel', container).onclick = async () => { const ids = $$('.brow:checked', container).map(c => c.value); if (!(await confirmBox(`${ids.length}건을 리스트에서 제거할까요?`))) return; await api('/blocked/bulk-delete', { method: 'POST', body: { ids } }); draw(); };
      $$('[data-del]', container).forEach(b => b.onclick = async () => { if (!(await confirmBox('제거할까요?'))) return; await api('/blocked/' + b.dataset.del, { method: 'DELETE' }); draw(); });
    };
    await draw();
  }

  async function renderAdvertisers(container) {
    let q = '';
    const draw = async () => {
      const rows = await api(`/advertisers?q=${encodeURIComponent(q)}`);
      container.innerHTML = `
        <div class="note">기광고주는 기존 거래 업체이므로 <b>뉴스레터 발송 대상</b>이며, 레퍼런스(신규 영업) 메일에서는 제외 옵션이 기본 적용됩니다. 뉴스레터를 받으려면 이메일이 등록되어 있어야 합니다.</div>
        <div class="grid grid-3">
          <div class="card"><div class="card-head"><h2>직접 추가</h2></div>
            <form id="af"><label class="field"><span>업체명 *</span><input name="name" required></label><label class="field"><span>웹사이트</span><input name="website"></label><label class="field"><span>이메일 (뉴스레터 수신)</span><input name="email"></label><label class="field"><span>업종</span><select name="industry">${industryOpts()}</select></label><button class="btn btn-primary btn-block">추가</button></form></div>
          <div class="card"><div class="card-head"><h2>엑셀로 추가</h2></div><div class="dropzone" id="dzAdv" data-text="업체명 · 웹사이트 · 이메일 · 업종 컬럼"></div><button class="btn btn-block mt" id="aUpload" disabled>업로드</button></div>
          <div class="card"><div class="card-head"><h2>구글 시트 동기화</h2></div><p class="small muted">기광고주 시트에서 새 항목을 가져옵니다 (링크 공유 필요).</p><a class="small" href="https://docs.google.com/spreadsheets/d/1IXDtknQCj5jTI-w-KXAERbc4IovvvmHdZkQqEflrYkg/edit?gid=1256917528" target="_blank" rel="noopener">시트 열기 ↗</a><button class="btn btn-block mt" id="aSync">시트에서 가져오기</button><div class="small muted mt" id="aSyncMsg"></div></div>
        </div>
        <div class="card">
          <div class="card-head"><h2>기광고주 리스트 <span class="muted small">총 ${fmt(rows.length)}건 · 이메일 보유 ${fmt(rows.filter(r => r.email).length)}</span></h2><div class="inline"><input class="input" style="width:220px" id="aq" value="${esc(q)}" placeholder="검색"><button class="btn btn-sm" id="asearch">검색</button></div></div>
          <div class="table-wrap"><table><thead><tr><th>업체명</th><th>웹사이트</th><th>이메일</th><th>업종</th><th>비고</th><th></th></tr></thead>
          <tbody>${rows.length ? rows.map(r => `<tr><td><b>${esc(r.name)}</b></td><td class="small">${r.website ? `<a href="${esc(/^https?:/.test(r.website) ? r.website : 'https://' + r.website)}" target="_blank" rel="noopener">${esc(r.website)}</a>` : '-'}</td><td class="small">${r.email ? esc(r.email) : '<span class="muted">미등록</span>'}</td><td>${esc(r.industry || '-')}</td><td class="small muted">${esc(r.note || '')}</td><td class="inline"><button class="btn btn-xs" data-edit="${r.id}">수정</button><button class="btn btn-xs btn-danger" data-del="${r.id}">제거</button></td></tr>`).join('') : '<tr><td colspan="6" class="empty">없음</td></tr>'}</tbody></table></div>
        </div>`;
      $('#af', container).onsubmit = async (e) => { e.preventDefault(); try { await api('/advertisers', { method: 'POST', body: Object.fromEntries(new FormData(e.target).entries()) }); toast('추가했습니다.', 'ok'); draw(); } catch (err) { toast(err.message, 'bad'); } };
      let file = null; fileDrop($('#dzAdv', container), f => { file = f; $('#aUpload', container).disabled = false; });
      $('#aUpload', container).onclick = async () => { const fd = new FormData(); fd.append('file', file); try { const r = await api('/advertisers/import', { method: 'POST', body: fd }); toast(`${r.added}건 추가${r.updated ? ` · 기존 ${r.updated}건에 이메일 추가` : ''}`, 'ok'); draw(); } catch (e) { toast(e.message, 'bad'); } };
      $('#aSync', container).onclick = async () => { $('#aSyncMsg', container).textContent = '가져오는 중…'; try { const r = await api('/advertisers/sync-sheet', { method: 'POST', body: {} }); $('#aSyncMsg', container).textContent = `시트 ${fmt(r.fetched)}행 → 신규 ${fmt(r.added)}건${r.updated ? ` · 기존 ${fmt(r.updated)}건에 이메일 추가` : ''}`; draw(); } catch (e) { $('#aSyncMsg', container).textContent = e.message; } };
      $('#asearch', container).onclick = () => { q = $('#aq', container).value; draw(); };
      $('#aq', container).onkeydown = e => { if (e.key === 'Enter') $('#asearch', container).click(); };
      $$('[data-del]', container).forEach(b => b.onclick = async () => { if (!(await confirmBox('제거할까요?'))) return; await api('/advertisers/' + b.dataset.del, { method: 'DELETE' }); draw(); });
      $$('[data-edit]', container).forEach(b => b.onclick = () => {
        const r = rows.find(x => x.id == b.dataset.edit);
        const m = modal(`<div class="modal-head"><h3>기광고주 수정</h3><button class="btn btn-xs" data-close>닫기</button></div><form id="ef"><div class="form-row"><label class="field"><span>업체명</span><input name="name" value="${esc(r.name)}"></label><label class="field"><span>웹사이트</span><input name="website" value="${esc(r.website)}"></label><label class="field"><span>이메일</span><input name="email" value="${esc(r.email)}"></label><label class="field"><span>업종</span><select name="industry">${industryOpts(r.industry)}</select></label></div><label class="field"><span>비고</span><input name="note" value="${esc(r.note)}"></label><div class="modal-foot"><button class="btn" type="button" data-close>취소</button><button class="btn btn-primary">저장</button></div></form>`);
        $('#ef', m.el).onsubmit = async (e) => { e.preventDefault(); await api('/advertisers/' + r.id, { method: 'PUT', body: Object.fromEntries(new FormData(e.target).entries()) }); m.close(); draw(); };
      });
    };
    await draw();
  }

  async function renderCustomers(container) {
    container.innerHTML = `
      <div class="card">
        <div class="card-head"><div><h2>업종별 고객 대량 등록</h2><div class="sub">업체명 · 이메일 · 전화번호 · 특이사항을 엑셀로 한 번에 등록합니다</div></div><a class="btn btn-sm" href="/api/templates/companies">템플릿 다운로드</a></div>
        <div class="form-row" id="custCat"></div>
        <div class="inline mb"><label class="check"><input type="checkbox" id="custAllSheets"> 모든 시트 읽기</label><label class="check"><input type="checkbox" id="custSheetInd"> 시트 이름을 업종으로 사용 (예: 시트명 "뷰티")</label></div>
        <div class="dropzone" id="dzCust" data-text="엑셀 파일을 끌어다 놓거나 클릭 (.xlsx/.xls/.csv)"></div>
        <div class="inline mt"><button class="btn btn-primary" id="custUpload" disabled>등록</button><span class="small muted" id="custMsg"></span></div>
        <div class="note mt" id="custDone" hidden></div>
        <div class="small muted mt">등록한 업체의 이메일은 <b>메일 발송</b> 화면에서 해당 업종을 선택하면 "메일 주소 대량 기입" 칸에 자동으로 채워집니다.</div>
      </div>
      <div id="custList"></div>`;
    categorySelects($('#custCat', container));
    let file = null; fileDrop($('#dzCust', container), f => { file = f; $('#custUpload', container).disabled = false; });
    $('#custUpload', container).onclick = async () => {
      const fd = new FormData(); fd.append('file', file);
      fd.append('industry', $('#custCat [name=industry]', container).value); fd.append('category_mid', $('#custCat [name=category_mid]', container).value); fd.append('category_sub', $('#custCat [name=category_sub]', container).value);
      fd.append('allSheets', $('#custAllSheets', container).checked ? '1' : '0'); fd.append('sheetAsIndustry', $('#custSheetInd', container).checked ? '1' : '0');
      $('#custMsg', container).textContent = '등록 중…';
      try {
        const r = await api('/companies/import', { method: 'POST', body: fd });
        $('#custMsg', container).textContent = `파일 ${fmt(r.parsed)}행 → 신규 ${fmt(r.added)}건, 중복 ${fmt(r.duplicated)}건`;
        toast('등록 완료', 'ok');
        // 업종별 등록 결과 + 그 업종으로 바로 메일 발송
        const done = $('#custDone', container);
        const inds = Object.entries(r.byIndustry || {});
        done.hidden = !inds.length;
        done.innerHTML = inds.length ? `<b>업종별 등록 결과</b> — 이메일이 있는 업체는 메일 발송 대상에 자동으로 포함됩니다.<div class="inline" style="margin-top:8px">${inds.map(([ind, st]) =>
          `<span class="chip on">${esc(ind)} ${fmt(st.added)}건 · 이메일 ${fmt(st.withEmail)}건</span>${META.industries.includes(ind) && st.withEmail ? `<button class="btn btn-xs btn-accent" data-send-ind="${esc(ind)}">${esc(ind)} 메일 발송</button>` : ''}`).join('')}</div>` : '';
        $$('[data-send-ind]', done).forEach(b => b.onclick = () => { try { sessionStorage.setItem('wp_mail_industry', b.dataset.sendInd); } catch { /* noop */ } location.hash = '#/mail/reference'; });
        renderCompanyList($('#custList', container));
      } catch (e) { $('#custMsg', container).textContent = ''; toast(e.message, 'bad'); }
    };
    await renderCompanyList($('#custList', container));
  }

  async function renderManageReferences(container) {
    container.innerHTML = `<div class="sub-nav" id="indNav"><a href="#" data-ind="" class="active">전체</a>${META.industries.map(i => `<a href="#" data-ind="${esc(i)}">${esc(i)}</a>`).join('')}</div><div id="refArea"></div>`;
    const area = $('#refArea', container);
    $$('[data-ind]', container).forEach(a => a.onclick = (e) => { e.preventDefault(); $$('[data-ind]', container).forEach(x => x.classList.toggle('active', x === a)); renderDocuments(area, 'reference', a.dataset.ind); });
    await renderDocuments(area, 'reference', '');
  }

  async function renderInquiries(container) {
    const state = { status: '', q: '' };
    let lastLatest = null;
    const draw = async (silent = false) => {
      const d = await api(`/inquiries?status=${encodeURIComponent(state.status)}&q=${encodeURIComponent(state.q)}`);
      if (lastLatest !== null && d.latestId > lastLatest) { toast('새 문의가 접수되었습니다!', 'ok'); try { if (Notification.permission === 'granted') new Notification('위플랫폼 - 새 문의 접수', { body: '고객 관리에서 확인해 주세요.' }); } catch { /* noop */ } }
      lastLatest = d.latestId;
      $('#inqBadge').hidden = !d.newCount;
      container.innerHTML = `
        <div class="note">고객 문의나 <b>무료 진단 신청</b>이 들어오면 이 화면에 실시간으로 표시됩니다 (10초마다 자동 갱신). 웹사이트 폼은 <code>POST /api/public/inquiry</code> (company, name, email, phone, industry, message, type=문의|진단신청)로 연동할 수 있습니다.</div>
        <div class="grid grid-4 mb">
          <div class="kpi"><div class="label">신규</div><div class="value" style="color:${d.newCount ? 'var(--bad)' : 'inherit'}">${fmt(d.newCount)}</div></div>
          <div class="kpi"><div class="label">처리중</div><div class="value">${fmt(d.rows.filter(r => r.status === '처리중').length)}</div></div>
          <div class="kpi"><div class="label">완료</div><div class="value">${fmt(d.rows.filter(r => r.status === '완료').length)}</div></div>
          <div class="kpi"><div class="label">알림</div><div class="value" style="font-size:14px;margin-top:10px"><button class="btn btn-sm" id="notifBtn">브라우저 알림 켜기</button></div></div>
        </div>
        <div class="card">
          <div class="card-head"><h2>문의 / 진단 신청 목록</h2><div class="inline"><select class="select" id="iStatus" style="width:120px"><option value="">전체 상태</option>${['신규', '처리중', '완료'].map(s => `<option ${state.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select><input class="input" id="iq" style="width:200px" placeholder="검색" value="${esc(state.q)}"><button class="btn btn-sm" id="isearch">검색</button><button class="btn btn-sm btn-primary" id="iAdd">문의 등록</button></div></div>
          <div class="table-wrap"><table><thead><tr><th>접수일시</th><th>유형</th><th>업체</th><th>담당자</th><th>연락처</th><th>업종</th><th>내용</th><th>상태</th><th>담당</th><th></th></tr></thead>
          <tbody>${d.rows.length ? d.rows.map(r => `<tr style="${r.status === '신규' ? 'background:#FFF8F8' : ''}"><td class="small">${dt(r.created_at)}</td><td>${tag(r.type, r.type === '진단신청' ? 'info' : '')}</td><td><b>${esc(r.company || '-')}</b></td><td>${esc(r.name || '-')}</td><td class="small">${esc(r.email)}<br>${esc(r.phone)}</td><td class="small">${esc(r.industry || '')}</td><td class="small"><span class="ellipsis" style="max-width:240px" title="${esc(r.message)}">${esc(r.message)}</span></td>
            <td><select class="select" data-status="${r.id}" style="width:auto;padding:4px 6px">${['신규', '처리중', '완료'].map(s => `<option ${s === r.status ? 'selected' : ''}>${s}</option>`).join('')}</select></td><td class="small">${esc(r.assignee || '')}</td><td class="inline"><button class="btn btn-xs" data-edit="${r.id}">상세</button><button class="btn btn-xs btn-danger" data-del="${r.id}">삭제</button></td></tr>`).join('') : '<tr><td colspan="10" class="empty">접수된 문의가 없습니다.</td></tr>'}</tbody></table></div>
        </div>`;
      $('#notifBtn', container).onclick = () => { if (!('Notification' in window)) return toast('이 브라우저는 알림을 지원하지 않습니다.', 'bad'); Notification.requestPermission().then(p => toast(p === 'granted' ? '알림이 켜졌습니다.' : '알림이 거부되었습니다.')); };
      $('#isearch', container).onclick = () => { state.status = $('#iStatus', container).value; state.q = $('#iq', container).value; draw(); };
      $('#iStatus', container).onchange = () => $('#isearch', container).click();
      $('#iq', container).onkeydown = e => { if (e.key === 'Enter') $('#isearch', container).click(); };
      $$('[data-status]', container).forEach(s => s.onchange = async () => { await api('/inquiries/' + s.dataset.status, { method: 'PUT', body: { status: s.value } }); toast('상태 변경', 'ok'); draw(); });
      $$('[data-del]', container).forEach(b => b.onclick = async () => { if (!(await confirmBox('삭제할까요?'))) return; await api('/inquiries/' + b.dataset.del, { method: 'DELETE' }); draw(); });
      $('#iAdd', container).onclick = () => inquiryForm({}, draw);
      $$('[data-edit]', container).forEach(b => b.onclick = () => inquiryForm(d.rows.find(x => x.id == b.dataset.edit), draw));
    };
    await draw();
    pollTimer = setInterval(() => draw(true).catch(() => {}), 10000);
  }

  function inquiryForm(r = {}, done) {
    const m = modal(`<div class="modal-head"><h3>${r.id ? '문의 상세' : '문의 등록'}</h3><button class="btn btn-xs" data-close>닫기</button></div><form id="if">
      <div class="form-row"><label class="field"><span>유형</span><select name="type">${['문의', '진단신청', '회신'].map(t => `<option ${t === (r.type || '문의') ? 'selected' : ''}>${t}</option>`).join('')}</select></label><label class="field"><span>상태</span><select name="status">${['신규', '처리중', '완료'].map(t => `<option ${t === (r.status || '신규') ? 'selected' : ''}>${t}</option>`).join('')}</select></label><label class="field"><span>담당자(사내)</span><input name="assignee" value="${esc(r.assignee || '')}"></label></div>
      <div class="form-row"><label class="field"><span>업체명</span><input name="company" value="${esc(r.company || '')}"></label><label class="field"><span>고객 담당자</span><input name="name" value="${esc(r.name || '')}"></label><label class="field"><span>업종</span><select name="industry">${industryOpts(r.industry || '')}</select></label></div>
      <div class="form-row"><label class="field"><span>이메일</span><input name="email" value="${esc(r.email || '')}"></label><label class="field"><span>전화번호</span><input name="phone" value="${esc(r.phone || '')}"></label></div>
      <label class="field"><span>문의 내용</span><textarea name="message">${esc(r.message || '')}</textarea></label>
      <label class="field"><span>대응 메모</span><textarea name="memo" style="min-height:70px">${esc(r.memo || '')}</textarea></label>
      ${r.id ? `<div class="small muted">접수 ${dt(r.created_at)} · 출처 ${esc(r.source)} · 수정 ${dt(r.updated_at)}</div>` : ''}
      <div class="modal-foot"><button class="btn" type="button" data-close>취소</button><button class="btn btn-primary">저장</button></div></form>`);
    $('#if', m.el).onsubmit = async (e) => { e.preventDefault(); const body = Object.fromEntries(new FormData(e.target).entries()); try { if (r.id) await api('/inquiries/' + r.id, { method: 'PUT', body }); else await api('/inquiries', { method: 'POST', body }); m.close(); toast('저장했습니다.', 'ok'); done && done(); } catch (err) { toast(err.message, 'bad'); } };
  }

  // ---------- 초기화 ----------
  const PROVIDER_NAMES = { brevo: 'Brevo', resend: 'Resend', gmail: 'Gmail', hiworks: '하이웍스', api: 'Brevo + Resend' };
  const providerName = (p) => PROVIDER_NAMES[p] || p || '';
  function refreshPill() {
    const pill = $('#smtpPill');
    const s = META.smtp;
    if (s.provider === 'api') {
      const q = s.quota || {};
      const names = [q.brevo && q.brevo.configured ? 'Brevo' : '', q.resend && q.resend.configured ? 'Resend' : ''].filter(Boolean).join('+') || 'Brevo+Resend';
      pill.textContent = s.configured ? `${names} · 오늘 ${fmt(q.used || 0)}/${fmt(q.limit || 0)}${q.scheduled ? ` · 예약 ${fmt(q.scheduled)}` : ''}${q.dryRun ? ' · 모의' : ''}` : '발송 API 키 미설정';
    } else {
      const name = s.provider === 'hiworks' ? '하이웍스' : 'Gmail';
      pill.textContent = s.configured ? `${name} ${s.user}${s.mode === 'relay' ? ' · 중계' : ''}` : '메일 계정 미설정';
    }
    pill.classList.remove('ok', 'bad');
    pill.classList.add(META.smtp.configured ? 'ok' : 'bad');
    refreshStorePill();
  }
  // 데이터 보관 상태 (자동 저장이 꺼져 있거나 오류면 빨갛게 표시)
  function refreshStorePill() {
    const pill = $('#storePill');
    if (!pill) return;
    api('/storage').then((s) => {
      const t = s.lastSavedAt ? new Date(s.lastSavedAt).toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit' }) : '';
      pill.hidden = false;
      pill.classList.remove('ok', 'bad');
      if (s.enabled && !s.error) { pill.textContent = `데이터 자동 저장${t ? ' · ' + t : ''}`; pill.classList.add('ok'); pill.title = '발송 내역·업체 DB·자료가 보관소에 자동 저장됩니다'; }
      else { pill.textContent = s.enabled ? '데이터 저장 오류' : '데이터 보관 꺼짐'; if (s.name) pill.classList.add('bad'); pill.title = s.error || '관리 › API 관리에서 상태를 확인해 주세요'; }
      // 운영 서버에서 보관이 동작하지 않으면 모든 화면 위에 알린다 (이 상태로 입력한 내용은 서버가 다시 켜질 때 사라진다)
      const warn = $('#storeWarn');
      if (warn) {
        const broken = !!s.name && (!s.enabled || !!s.error);
        warn.hidden = !broken;
        if (broken) warn.textContent = `데이터가 보관소에 저장되지 않고 있습니다. 지금 입력하는 내용은 서버가 다시 켜질 때 사라질 수 있습니다. (${s.error || '보관 꺼짐'})`;
      }
    }).catch(() => {});
  }

  // 확장 화면(sales.js) 연결
  if (typeof window.WP_EXT === 'function') {
    window.WP_EXT({
      $, $$, esc, fmt, pct, dt, api, toast, modal, confirmBox, tag, opts, industryOpts, statusTag, replyTag, platformName, routes, ext: EXT,
      meta: () => META, setMeta: (m) => { META = m; }, refreshPill, providerName,
      openCampaign: (id, cb) => openCampaign(id, cb),
    });
  }

  async function init() {
    try { META = await api('/meta'); } catch { return; }
    refreshPill();
    setInterval(refreshStorePill, 30000);
    api('/inquiries?status=신규').then(d => { $('#inqBadge').hidden = !d.newCount; }).catch(() => {});
    $('#logoutBtn').onclick = async () => { await api('/logout', { method: 'POST' }); location.href = '/login.html'; };
    $('#menuBtn').onclick = () => $('#sidebar').classList.toggle('open');
    window.addEventListener('hashchange', navigate);
    navigate();
  }
  init();
})();
