/* 위플랫폼 메일 자동화 - 세일즈 현황 화면 (대시보드 · DB 현황 · 본문 양식 · API 관리)
   app.js가 window.WP_EXT(WP)를 호출해 연결한다. */
window.WP_EXT = function (WP) {
  const { $, $$, esc, fmt, api, toast, modal, tag, routes, ext } = WP;
  const opt = (v, label, sel) => `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${esc(label)}</option>`;
  const pctText = (n) => `${Number(n || 0)}%`;

  // =====================================================================
  // 대시보드 — 영업 세일즈 현황
  // =====================================================================
  routes.dashboard = async () => {
    $('#pageTitle').textContent = '대시보드';
    let period = 'week';
    const periodName = { week: '이번 주', month: '이번 달', lastMonth: '지난 달', quarter: '이번 분기', all: '전체 기간' };
    const periodButton = { week: '이번 주', month: '이번 달', lastMonth: '지난 달', quarter: '분기', all: '전체 기간' };

    const draw = async () => {
      const d = await api('/sales/dashboard?period=' + period);
      const meta = WP.meta ? WP.meta() : null;
      const q = meta && meta.smtp && meta.smtp.provider === 'api' ? await api('/mail/quota').catch(() => null) : null;
      const k = d.kpis, tw = d.thisWeek, nw = d.nextWeek, pn = periodName[period];
      const kpi = (no, label, value, unit, sub, hero) => `
        <div class="skpi ${hero ? 'hero' : ''}">
          <div class="skpi-top"><span class="skpi-no">${no}</span><span class="skpi-label">${label}</span></div>
          <div class="skpi-val"><b>${fmt(value)}</b><span>${unit}</span></div>
          <div class="skpi-sub">${sub}</div>
        </div>`;
      const statusPill = (s) => `<span class="spill ${s === '진행중' ? 'now' : s === '예정' ? 'plan' : 'done'}">${s}</span>`;
      const dash = (r, key, suffix = '') => (r.empty || (r.status === '예정' && key !== 'list') ? '<span class="muted">-</span>' : fmt(r[key]) + suffix);
      const progress = tw.target ? Math.min(100, Math.round(tw.sent / tw.target * 100)) : 0;
      const maxFunnel = Math.max(1, d.funnel[0].value);

      $('#content').innerHTML = `
        <div class="sdash-head">
          <div><div class="muted small">${esc(d.header.team)} · ${esc(d.header.label)}</div><h2>영업 세일즈 현황</h2></div>
          <div class="inline">
            <span class="small muted">${esc(d.range.from)} ~ ${esc(d.range.to)}</span>
            ${['week', 'month', 'lastMonth', 'quarter', 'all'].map(p => `<button class="btn ${p === period ? 'btn-primary' : ''}" data-period="${p}">${periodButton[p]}</button>`).join('')}
            <a class="btn btn-accent" href="#/mail/history">발송내역 열기</a>
          </div>
        </div>

        <div class="skpis">
          ${kpi('01', '신규컨택', k.newContacts, '건', `${pn} 신규 등록 업체`)}
          ${kpi('02', '업종현황', k.industries, '개 업종', `이번 주: ${esc(k.thisWeekIndustry || '미정')}`)}
          ${kpi('03', '발송', k.sent, '건', `${pn} 발송 메일`)}
          ${kpi('04', '회신 · 수락 광고주', k.replied, '건', `회신율 ${pctText(k.rate)} · 무료진단 대기 ${fmt(k.auditPending)}`, true)}
          ${kpi('05', '거절', k.rejected, '건', '거절 사유는 발송내역 메모에 기록')}
          ${kpi('06', '미응답', k.noReply, '건', '리마인드 대상')}
          ${kpi('07', '뉴스레터 수신동의', k.consent, '건', `누적 ${fmt(k.consentTotal)}건 · 뉴스레터 발송 대상`)}
        </div>

        ${q ? `<section class="card" style="margin-bottom:16px">
          <div class="card-head"><div><div class="seyebrow">오늘 발송 한도 · ${esc(q.day)}</div><h2>${fmt(q.used)} / ${fmt(q.limit)}건 사용 · 남은 <span style="color:var(--ok)">${fmt(q.remaining)}</span>건</h2></div>
            <div class="inline">${q.dryRun ? tag('모의 발송 모드', 'warn') : ''}${q.scheduled ? `<span class="small">예약 대기 <b>${fmt(q.scheduled)}</b>건${q.nextScheduledAt ? ' · ' + esc(q.nextScheduledAt) : ''}</span>` : ''}<a class="btn btn-sm" href="#/manage/api">API 관리</a></div></div>
          <div class="grid grid-2">${[['Brevo (주 발송)', q.brevo], ['Resend (보조)', q.resend]].map(([name, p]) => `<div><div class="qbar-line"><span>${name}${p.configured ? '' : ' <span class="tag bad">미설정</span>'}${p.blocked ? ' <span class="tag warn">잠시 사용 안 함</span>' : ''}</span><span>${fmt(p.used)} / ${fmt(p.limit)}건</span></div><div class="qbar"><i style="width:${p.limit ? Math.min(100, Math.round(p.used / p.limit * 100)) : 0}%"></i></div></div>`).join('')}</div>
          ${[['Brevo', q.brevo], ['Resend', q.resend]].filter(([, p]) => p.blocked).map(([name, p]) => `<div class="note warn" style="margin-top:10px"><b>${name}</b>가 발송을 거절해 다른 발송사로 보내고 있습니다 (30분 뒤 다시 시도). ${esc(p.blocked)}</div>`).join('')}
          <div class="small muted mt">Brevo 한도를 먼저 쓰고 다 차면 Resend로 넘어갑니다. 둘 다 소진되면 남은 건은 다음 날 ${q.startHour}시에 자동 발송됩니다.</div>
        </section>` : ''}
        <div class="sdash-row">
          <section class="card sdash-replies">
            <div class="card-head">
              <div><div class="seyebrow">최우선 관리</div><h2>회신 광고주 · ${fmt(d.replies.length)}곳</h2></div>
              <a href="#/mail/history" class="small">발송내역에서 전체 보기</a>
            </div>
            <div class="table-wrap"><table>
              <thead><tr><th>업체명</th><th>업종 · 주차</th><th>회신일</th><th>무료진단</th><th>다음 액션</th><th>담당</th><th>단계</th><th>뉴스레터</th></tr></thead>
              <tbody>${d.replies.length ? d.replies.map(r => `<tr data-send="${r.id}">
                <td><button class="btn-link" data-open="${r.campaign_id}">${esc(r.name)}</button><div class="small muted">${esc(r.email)}</div></td>
                <td>${esc(r.industry)} <span class="muted small">${esc(r.week)}</span></td>
                <td class="small">${esc(r.replied_at || '-')}</td>
                <td><select class="select sm" data-f="audit_status">${['미작성', '작성중', '전달완료'].map(v => opt(v, v, r.audit_status)).join('')}</select></td>
                <td><input class="input sm" data-f="next_action" value="${esc(r.next_action)}" placeholder="예: 무료진단 작성"></td>
                <td><input class="input sm" data-f="assignee" value="${esc(r.assignee)}" placeholder="AE" style="width:70px"></td>
                <td><select class="select sm" data-f="stage">${[['', '진단컨택'], ['제안컨택', '제안컨택 전환'], ['계약', '계약']].map(([v, l]) => opt(v, l, r.stage)).join('')}</select></td>
                <td class="center"><input type="checkbox" data-f="newsletter_consent" ${r.newsletter_consent ? 'checked' : ''} title="뉴스레터 수신 동의"></td>
              </tr>`).join('') : '<tr><td colspan="8" class="empty">아직 회신한 광고주가 없습니다. 회신이 오면 수신함에서 자동으로 반영되고, 발송내역에서 직접 바꿀 수도 있습니다.</td></tr>'}</tbody>
            </table></div>
          </section>

          <section class="sweek">
            <div><div class="sweek-sub">이번 주 발송 업종 · ${esc(tw.range)}</div><div class="sweek-title">${esc(tw.industries.join(' · ') || '업종 미배정')}</div></div>
            <div>
              <div class="sweek-line"><span>발송 진행</span><span>${fmt(tw.sent)} / ${fmt(tw.target)}건</span></div>
              <div class="sweek-bar"><i style="width:${progress}%"></i></div>
            </div>
            <div class="sweek-reply"><span>회신</span><span><b>${fmt(tw.replied)}</b> 건 · ${pctText(tw.rate)}</span></div>
            <div class="sweek-mini">
              <div><span>수신동의</span><b>${fmt(tw.consent)}</b></div>
              <div><span>거절</span><b>${fmt(tw.rejected)}</b></div>
              <div><span>미응답</span><b>${fmt(tw.noReply)}</b></div>
            </div>
            <div class="sweek-next">다음 주 예정 · <strong>${esc(nw.industry || '업종 미배정')}</strong>${nw.industry ? ` 리스트 ${fmt(nw.listReady)}건 준비` : ''}</div>
          </section>
        </div>

        <section class="card">
          <div class="card-head">
            <div><h2>주간 업종별 세일즈 현황</h2><div class="sub">주차마다 어떤 업종을 얼마나 진행했는지 · 리스트는 지난 주=발송 대상 수, 이번 주·예정 주=발송 가능한 DB 수</div></div>
            <button class="btn" id="editPlan">주차 · 업종 일정 편집</button>
          </div>
          <div class="table-wrap"><table class="sweekly">
            <thead><tr><th>주차</th><th>업종</th><th class="num">리스트</th><th class="num">발송</th><th class="num acc">회신</th><th class="num acc">회신율</th><th class="num">수신동의</th><th class="num">거절</th><th class="num">미응답</th><th class="center">상태</th></tr></thead>
            <tbody>
              ${d.weekly.rows.map(r => `<tr class="${r.status === '진행중' ? 'now' : ''}">
                <th scope="row">${esc(r.label)}<span>${esc(r.range)}</span></th>
                <td>${r.empty ? '<span class="muted">업종 미배정</span>' : `<b>${esc(r.industry)}</b>${r.planned ? '' : ' <span class="muted small">(일정 외)</span>'}`}</td>
                <td class="num">${dash(r, 'list')}</td><td class="num">${dash(r, 'sent')}</td>
                <td class="num acc">${dash(r, 'replied')}</td><td class="num acc">${dash(r, 'rate', '%')}</td>
                <td class="num">${dash(r, 'consent')}</td><td class="num">${dash(r, 'rejected')}</td><td class="num">${dash(r, 'noReply')}</td>
                <td class="center">${statusPill(r.status)}</td></tr>`).join('')}
              <tr class="total"><th scope="row" colspan="2">누적 합계</th><td class="num">${fmt(d.weekly.totals.list)}</td><td class="num">${fmt(d.weekly.totals.sent)}</td><td class="num acc">${fmt(d.weekly.totals.replied)}</td><td class="num acc">${pctText(d.weekly.totals.rate)}</td><td class="num">${fmt(d.weekly.totals.consent)}</td><td class="num">${fmt(d.weekly.totals.rejected)}</td><td class="num">${fmt(d.weekly.totals.noReply)}</td><td></td></tr>
            </tbody>
          </table></div>
        </section>

        <div class="grid grid-2">
          <section class="card">
            <div class="card-head"><div><h2>진단컨택 → 제안컨택 전환</h2><div class="sub">전체 누적 기준</div></div></div>
            <div class="sfunnel">${d.funnel.map(f => `<div><div class="sfunnel-line"><span>${esc(f.label)}</span><b>${fmt(f.value)}건</b></div><div class="bar"><i style="width:${Math.round(f.value / maxFunnel * 100)}%"></i></div></div>`).join('')}</div>
          </section>
          <section class="card">
            <div class="card-head"><h2>오늘 할 일</h2></div>
            <div class="stodo">
              <a href="#/dashboard" class="strong"><span>회신 업체 무료진단 작성 · 전달</span><b class="acc">${fmt(d.todo.auditPending)}건</b></a>
              <a href="#/dashboard"><span>제안컨택 운영안 작성 · 발송</span><b>${fmt(d.todo.proposal)}건</b></a>
              <a href="#/collect"><span>다음 주 업종 발송리스트 준비${d.todo.nextWeekIndustry ? ` (${esc(d.todo.nextWeekIndustry)})` : ''}</span><b>${d.todo.nextWeekIndustry ? fmt(d.todo.nextWeekList) + '건' : '업종 미배정'}</b></a>
              <a href="#/mail/history"><span>미응답 리마인드 메일 (발송 후 7일 경과)</span><b>${fmt(d.todo.remind)}건</b></a>
              <a href="#/manage/inquiries"><span>신규 문의 · 진단 신청 확인</span><b>${fmt(d.todo.newInquiries)}건</b></a>
            </div>
          </section>
        </div>`;

      $$('[data-period]').forEach(b => b.onclick = () => { period = b.dataset.period; draw(); });
      $('#editPlan').onclick = () => editWeekPlan(draw);
      $$('[data-open]').forEach(b => b.onclick = () => WP.openCampaign(b.dataset.open, draw));
      $$('tr[data-send]').forEach(tr => {
        const save = async (el) => {
          const body = {};
          body[el.dataset.f] = el.type === 'checkbox' ? el.checked : el.value;
          try { await api('/sales/sends/' + tr.dataset.send, { method: 'PUT', body }); toast('저장됨', 'ok'); if (['audit_status', 'stage', 'newsletter_consent'].includes(el.dataset.f)) draw(); }
          catch (e) { toast(e.message, 'bad'); }
        };
        $$('[data-f]', tr).forEach(el => el.onchange = () => save(el));
      });
    };

    await draw();
  };

  // 주차 · 업종 일정 편집
  async function editWeekPlan(done) {
    const d = await api('/sales/week-plan');
    const m = modal(`<div class="modal-head"><div><h3>주차 · 업종 일정 편집</h3><div class="small muted">한 주에 한 업종씩 발송하는 일정입니다. 비워 두면 그 주는 미배정으로 표시됩니다.</div></div><button class="btn btn-xs" data-close>닫기</button></div>
      <table><thead><tr><th>주차</th><th>기간</th><th>업종</th></tr></thead><tbody>
      ${d.weeks.map(w => `<tr class="${w.current ? 'now' : ''}"><td><b>${esc(w.label)}</b>${w.current ? ' ' + tag('이번 주', 'info') : ''}</td><td class="small muted">${esc(w.range)}</td>
        <td><select class="select" data-week="${w.start}"><option value="">미배정</option>${d.industries.map(i => opt(i, i, w.industry)).join('')}</select></td></tr>`).join('')}
      </tbody></table>
      <div class="modal-foot"><button class="btn" data-close>취소</button><button class="btn btn-primary" id="planSave">저장</button></div>`);
    $('#planSave', m.el).onclick = async () => {
      const weeks = $$('[data-week]', m.el).map(s => ({ start: s.dataset.week, industry: s.value }));
      try { await api('/sales/week-plan', { method: 'PUT', body: { weeks } }); m.close(); toast('일정을 저장했습니다.', 'ok'); done && done(); }
      catch (e) { toast(e.message, 'bad'); }
    };
  }
  ext.editWeekPlan = editWeekPlan;

  // =====================================================================
  // DB수집 › DB 현황 (업종 × 매체)
  // =====================================================================
  ext.renderDbStatus = async (container) => {
    const draw = async () => {
      const d = await api('/sales/db-summary');
      const cell = (n) => (n ? fmt(n) : '<span class="muted">·</span>');
      const stTag = (s) => tag(s, s === '여유' ? 'ok' : s === '보강 필요' ? 'warn' : s === '리스트 없음' ? 'bad' : '');
      const kindTag = { list: tag('리스트 보강', 'warn'), email: tag('이메일 보강', 'info'), industry: tag('업종 지정', '') };
      container.innerHTML = `
        <div class="note">주차별 발송 일정에 맞춰 <b>어떤 업종의 DB가 얼마나 준비됐는지</b> 확인하는 화면입니다. 발송 가능 = 이메일이 있고, 아직 컨택하지 않았고, 영업정지 리스트에 없는 업체 수입니다.</div>
        <div class="grid grid-2">
          <section class="card">
            <div class="card-head"><div><h2>정리가 필요한 DB 리스트</h2><div class="sub">가까운 발송 일정 순 · 주간 목표에 못 미치는 업종부터</div></div>
              <div class="inline"><span class="small muted">주간 목표</span><input class="input sm" id="dbTarget" type="number" min="1" value="${d.target}" style="width:80px"><span class="small muted">건</span><button class="btn btn-sm" id="dbTargetSave">저장</button></div></div>
            ${d.todo.length ? `<div class="stodo plain">${d.todo.map(t => `<div><span>${kindTag[t.kind] || ''} <b>${esc(t.industry)}</b> — ${esc(t.message)}</span></div>`).join('')}</div>`
              : '<div class="empty">정리가 필요한 리스트가 없습니다. 주차 일정을 배정하면 일정 대비 부족한 업종이 여기에 표시됩니다.</div>'}
            <div class="inline mt"><button class="btn btn-sm" id="dbPlan">주차 · 업종 일정 편집</button><a class="btn btn-sm" href="/api/templates/companies">업로드 템플릿</a></div>
          </section>
          <section class="card">
            <div class="card-head"><h2>전체 DB 요약</h2></div>
            <div class="grid grid-3">
              <div><div class="muted small">전체 업체</div><div class="sbig">${fmt(d.totals.total)}</div></div>
              <div><div class="muted small">이메일 보유</div><div class="sbig">${fmt(d.totals.withEmail)}</div><div class="small muted">없음 ${fmt(d.totals.noEmail)}</div></div>
              <div><div class="muted small">발송 가능</div><div class="sbig" style="color:var(--accent-ink)">${fmt(d.totals.remaining)}</div><div class="small muted">컨택 완료 ${fmt(d.totals.contacted)} · 영업정지 ${fmt(d.totals.blocked)}</div></div>
            </div>
            <hr>
            <div class="small muted mb">매체별 수집량</div>
            <div class="chips">${d.platforms.map(p => `<span class="chip ${d.totals.byPlatform[p.key] ? 'on' : ''}">${esc(p.name)} ${fmt(d.totals.byPlatform[p.key] || 0)}</span>`).join('')}<span class="chip ${d.totals.excel ? 'on' : ''}">엑셀 업로드 ${fmt(d.totals.excel)}</span><span class="chip ${d.totals.manual ? 'on' : ''}">직접 등록 ${fmt(d.totals.manual)}</span></div>
          </section>
        </div>
        <section class="card">
          <div class="card-head"><div><h2>업종 × 매체 DB량</h2><div class="sub">업종별로 어느 매체에서 몇 건이 모였는지 · 발송 예정 주차와 준비 상태</div></div></div>
          <div class="table-wrap"><table class="sdb">
            <thead><tr><th>업종</th><th class="num">합계</th><th class="num">이메일 보유</th><th class="num">이메일 없음</th><th class="num">컨택 완료</th><th class="num">영업정지</th><th class="num acc">발송 가능</th>
              ${d.platforms.map(p => `<th class="num pf">${esc(p.name)}</th>`).join('')}<th class="num pf">엑셀</th><th class="num pf">직접</th><th>발송 예정</th><th>상태</th></tr></thead>
            <tbody>${d.rows.map(r => `<tr>
              <th scope="row">${esc(r.industry)}</th><td class="num"><b>${cell(r.total)}</b></td><td class="num">${cell(r.withEmail)}</td><td class="num">${cell(r.noEmail)}</td><td class="num">${cell(r.contacted)}</td><td class="num">${cell(r.blocked)}</td><td class="num acc"><b>${cell(r.remaining)}</b></td>
              ${d.platforms.map(p => `<td class="num pf">${cell(r.byPlatform[p.key])}</td>`).join('')}<td class="num pf">${cell(r.excel)}</td><td class="num pf">${cell(r.manual)}</td>
              <td class="small">${r.plannedWeeks.length ? esc(r.plannedWeeks.join(', ')) : '<span class="muted">-</span>'}</td><td>${stTag(r.status)}</td></tr>`).join('')}
              <tr class="total"><th scope="row">합계</th><td class="num">${fmt(d.totals.total)}</td><td class="num">${fmt(d.totals.withEmail)}</td><td class="num">${fmt(d.totals.noEmail)}</td><td class="num">${fmt(d.totals.contacted)}</td><td class="num">${fmt(d.totals.blocked)}</td><td class="num acc">${fmt(d.totals.remaining)}</td>
              ${d.platforms.map(p => `<td class="num pf">${fmt(d.totals.byPlatform[p.key] || 0)}</td>`).join('')}<td class="num pf">${fmt(d.totals.excel)}</td><td class="num pf">${fmt(d.totals.manual)}</td><td></td><td></td></tr>
            </tbody></table></div>
        </section>`;
      $('#dbTargetSave', container).onclick = async () => { await api('/sales/db-target', { method: 'PUT', body: { target: Number($('#dbTarget', container).value) } }); toast('주간 목표를 저장했습니다.', 'ok'); draw(); };
      $('#dbPlan', container).onclick = () => editWeekPlan(draw);
    };
    await draw();
  };

  // =====================================================================
  // 메일 발송 › 업종별 본문 양식
  // =====================================================================
  ext.bindTemplates = async (container) => {
    const sel = $('#mTemplate', container);
    if (!sel) return;
    let data;
    try { data = await api('/sales/templates'); } catch { return; }
    const subject = $('#mSubject', container), body = $('#mBodyText', container);
    const manual = { subject: subject.value, body: body.value };
    const fill = () => { sel.innerHTML = opt('', '직접 작성', sel.value) + data.templates.map(t => opt(t.key, `${t.name}${t.custom ? ' (수정됨)' : ''}`, sel.value)).join(''); };
    const apply = (key) => {
      const t = data.templates.find(x => x.key === key);
      sel.value = t ? key : '';
      subject.value = t ? t.subject : manual.subject;
      body.value = t ? t.body : manual.body;
      body.dispatchEvent(new Event('input'));              // 스팸 단어 안내 등 본문 변경에 걸린 처리도 같이 돈다
      $('#mTplSave', container).disabled = !t; $('#mTplReset', container).disabled = !t || !t.custom;
      $('#mTplInfo', container).textContent = t ? `적용 업종: ${t.industries.join(', ')}` : '양식을 고르거나 업종을 선택하면 해당 업종 본문이 채워집니다.';
    };
    fill(); apply('');
    sel.onchange = () => apply(sel.value);
    // 업종을 고르면 그 업종의 양식을 자동 선택. 맞는 양식이 없는 업종은 직접 작성으로 되돌려 다른 업종 본문이 나가지 않게 한다
    $('#mIndustry', container).addEventListener('change', (e) => { apply(data.byIndustry[e.target.value] || ''); });
    $('#mTplSave', container).onclick = async () => {
      if (!sel.value) return;
      try { await api('/sales/templates/' + sel.value, { method: 'PUT', body: { subject: subject.value, body: body.value } }); data = await api('/sales/templates'); const cur = sel.value; fill(); sel.value = cur; apply(cur); toast('이 업종 양식으로 저장했습니다.', 'ok'); }
      catch (e) { toast(e.message, 'bad'); }
    };
    $('#mTplReset', container).onclick = async () => {
      if (!sel.value) return;
      await api('/sales/templates/' + sel.value, { method: 'DELETE' }); data = await api('/sales/templates'); const cur = sel.value; fill(); sel.value = cur; apply(cur); toast('기본 양식으로 되돌렸습니다.', 'ok');
    };
  };

  // =====================================================================
  // 관리 › API 관리  (1 발송: Brevo + Resend API · 2 발송 정보 · 3 수신: Gmail IMAP · 4 웹훅 · 5 하이웍스(보류))
  // =====================================================================
  ext.renderApiSettings = async (container) => {
    const draw = async () => {
      const d = await api('/settings');
      const st = await api('/storage').catch(() => ({ enabled: false, error: '보관 상태를 확인하지 못했습니다.' }));
      const rs = await api('/reply-sheet?limit=8').catch(() => ({ status: { configured: false }, recent: [] }));
      const when = (iso) => { const t = new Date(iso); return isNaN(t) ? '-' : t.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }); };
      const by = (...groups) => d.fields.filter(f => groups.includes(f.group));
      const field = (key) => d.fields.find(f => f.key === key) || {};
      const optional = /REPLY_TO|MAIL_FROM$|RELAY|SMTP_|POP3_|INBOX_STORE_ALL|MAIL_DRY_RUN|MAIL_FOOTER|PUBLIC_URL|WEBHOOK_TOKEN|NAVER|SHEET|DAILY_LIMIT|SCHEDULE_HOUR|INBOX_/;
      const srcTag = (f) => f.source === 'db' ? tag('화면에서 설정', 'ok') : f.source === 'env' ? tag('환경변수', 'info') : tag('미설정', f.def || optional.test(f.key) ? '' : 'bad');
      const input = (f) => `<label class="field"><span>${esc(f.label)} ${srcTag(f)}</span><input name="${f.key}" value="${esc(f.value)}" placeholder="${esc(f.def || '')}" ${f.secret ? 'autocomplete="new-password"' : ''}><span class="help mono">${f.key}</span></label>`;
      const testBtn = (id, label) => `<button type="button" class="btn btn-sm" id="${id}">${label}</button><span class="small" id="${id}Msg"></span>`;
      const card = (title, sub, fields, tests = '', help = '') => `
        <div class="card"><div class="card-head"><div><h2>${title}</h2><div class="sub">${sub}</div></div><div class="inline">${tests}</div></div>${help}${fields.length ? `<div class="form-row">${fields.map(input).join('')}</div>` : ''}</div>`;
      const ul = (items) => `<div class="note" style="margin-top:12px"><ul style="margin:0 0 0 18px;padding:0;line-height:1.8">${items.map(i => `<li>${i}</li>`).join('')}</ul></div>`;
      const sm = d.smtp, q = sm.quota || {}, ib = d.inbox || {};
      const isApi = sm.provider === 'api';
      const provName = { api: 'Brevo + Resend API', gmail: 'Gmail SMTP (중계)', hiworks: '하이웍스 SMTP (보류)' }[sm.provider] || sm.provider;
      const prov = (name, p) => p ? (p.configured ? `${name} <b>${fmt(p.used)}/${fmt(p.limit)}</b>${p.blocked ? ' <span class="tag warn" title="' + esc(p.blocked) + '">잠시 사용 안 함</span>' : ''}` : `${name} <span class="tag bad">미설정</span>`) : name;
      const gmailUser = ib.user || field('GMAIL_USER').value || '';

      container.innerHTML = `
        <div class="note">여기서 저장한 값은 환경변수보다 <b>우선</b> 적용되며 바로 반영됩니다. 비워 두면 Render 환경변수 값으로 돌아갑니다. 비밀 값(API 키 · 비밀번호)은 가려서 표시되며, 바꾸려면 새 값을 입력하세요. <b>API 키와 비밀번호는 이 화면이나 Render 환경변수에만 넣고 문서 · 채팅에는 적지 않습니다.</b><br>
        <span class="small muted">${st.enabled ? '여기서 저장한 값도 아래 데이터 보관소에 함께 저장되어 재배포 뒤에도 유지됩니다.' : '데이터 보관이 꺼져 있으면 재배포 시 화면에서 저장한 값이 사라집니다. 오래 쓸 값은 Render 대시보드의 Environment에도 넣어 두세요.'}</span></div>
        <div class="card"><div class="card-head"><div><h2>데이터 보관</h2><div class="sub">발송 내역 · 업체 DB · 등록 자료 · 대시보드 기록 · 화면 설정을 Cloudflare 보관소에 자동 저장하고, 서버가 다시 켜질 때 되살립니다</div></div>
          <div class="inline"><button type="button" class="btn btn-sm" id="storeSave" ${st.enabled ? '' : 'disabled'}>지금 저장</button><span class="small" id="storeSaveMsg"></span></div></div>
          ${st.enabled ? `<div class="note ${st.error ? 'warn' : ''}" style="margin-top:12px">
              <ul style="margin:0 0 0 18px;padding:0;line-height:1.8">
                <li>상태: <b>${st.error ? '저장 오류' : '자동 저장 중'}</b>${st.pending ? ' · 저장 대기 중인 변경 있음' : ''}${st.error ? ` — ${esc(st.error)}` : ''}</li>
                <li>마지막 저장: <b>${st.lastSavedAt ? esc(when(st.lastSavedAt)) : '아직 없음'}</b>${st.lastSize ? ` · ${fmt(Math.max(1, Math.round(st.lastSize / 1024)))}KB` : ''} · 등록 자료 ${fmt(st.files)}개</li>
                <li>이번 서버 시작 때: ${st.restored === 'snapshot' ? `보관본(${esc(when(st.snapshotSavedAt))} 저장분)을 불러왔습니다` : '보관본이 없어 새로 시작했습니다'}</li>
                <li>변경이 생기면 수십 초 안에 자동 저장되며, 날짜별 사본을 14일간 따로 보관합니다.</li>
              </ul></div>`
            : `<div class="note warn" style="margin-top:12px">데이터 보관이 꺼져 있습니다. ${esc(st.error || '환경변수 DATA_STORE_KEY가 설정되지 않았습니다 (로컬 개발 환경에서는 꺼져 있는 것이 정상입니다).')}<br>이 상태에서는 서버가 다시 켜질 때 데이터가 사라집니다.</div>`}
        </div>
        <form id="setForm">
          ${card('1. 발송 — Brevo + Resend API (주 발송)', `보낸 사람 <b>${esc(sm.fromName || '위플랫폼')} &lt;${esc(sm.from || '-')}&gt;</b> · 현재 발송 경로 <b>${provName}</b>${isApi ? ` · 오늘 ${prov('Brevo', q.brevo)} · ${prov('Resend', q.resend)} · 남은 <b>${fmt(q.remaining || 0)}</b>건 · 예약 대기 ${fmt(q.scheduled || 0)}건` : ''}${q.dryRun ? ' · <b style="color:var(--warn,#c47a00)">모의 발송 모드</b>' : ''}`, by('provider', 'api'),
            testBtn('testBrevo', 'Brevo 연결 테스트') + testBtn('testResend', 'Resend 연결 테스트'),
            ul([
              'HTTPS API로 직접 보내므로 중계 서버 없이 빠르게 발송됩니다. <b>Brevo(하루 300통)</b>를 먼저 쓰고 다 차면 <b>Resend(하루 100통)</b>로 넘어가며, 둘 다 차면 남은 건은 <b>다음 날 ' + esc(String(q.startHour == null ? 9 : q.startHour)) + '시</b>에 자동 발송됩니다. 요금제를 올리면 한도 칸의 숫자만 바꾸면 됩니다.',
              '두 서비스 모두 <b>weplatform.kr 도메인 인증</b>(SPF · DKIM · DMARC 레코드를 카페24 DNS에 추가)이 끝나야 contact@weplatform.kr 이름으로 나갑니다. 연결 테스트가 발신자 · 도메인 인증 상태도 함께 알려 줍니다.',
              'API 키 만드는 곳: Brevo › SMTP &amp; API › API Keys, Resend › API Keys. 키는 이 화면이나 Render 환경변수에만 넣습니다.',
              '발송 경로 칸: <b>api</b>(기본) · <b>gmail</b>(Gmail SMTP — 아래 Gmail 계정과 중계 서버 필요. Brevo가 비동의 발송을 거절해 2026-11-18부터 이 경로를 사용) · hiworks(보류).',
            ]))}

          ${card('2. 발송 정보 · 메일 하단 문구', `자료 다운로드 링크 · 수신거부 링크는 <b>${esc(sm.publicUrl || '')}</b> 주소로 만들어집니다`, by('mail'), '',
            ul([
              '모든 메일 하단에 발신자 정보와 <b>수신거부 링크</b>가 자동으로 붙습니다. 수신거부를 누른 주소는 <a href="#/manage/blocked">영업정지 리스트</a>에 자동 등록되어 다시 발송되지 않습니다.',
              '회신 받을 주소(contact@weplatform.kr)로 온 답장은 하이웍스에서 아래 Gmail 받은편지함으로 <b>자동 전달(포워딩)</b>되어야 회신이 자동 반영됩니다.',
              '첨부 대신 다운로드 링크를 보내므로 메일이 가볍고 스팸 판정이 줄어들며, 수신자가 링크를 열면 발송내역에 "열람"으로 표시됩니다.',
            ]))}

          ${card('3. 수신 — Gmail (받은편지함 IMAP · SMTP 발송)', `계정 <b>${esc(gmailUser || '미설정')}</b> · ${ib.configured ? `imap.gmail.com:993 · ${ib.pollMinutes > 0 ? ib.pollMinutes + '분마다 자동 확인' : '수동 확인만'} · 마지막 확인 ${esc(ib.lastCheck || '없음')}` : '<b>수신 설정 안 됨</b>'}`, by('gmail', 'inbox'),
            testBtn('testInbox', '수신 연결 테스트') + testBtn('testGmailSend', 'Gmail 발송 테스트'),
            ul([
              '발송은 Brevo · Resend가 맡고, Gmail은 <b>회신 · 반송 · 문의 메일을 읽는 용도</b>입니다. 하이웍스 contact@weplatform.kr 로 온 메일을 이 Gmail(weplatform0@gmail.com)로 자동 전달해 두세요.',
              '비밀번호 칸에는 Google 계정 비밀번호가 아니라 <b>16자리 앱 비밀번호</b>를 넣습니다 (2단계 인증이 켜진 계정에서 발급).',
              'Gmail 발송은 발송 경로가 gmail일 때 쓰입니다 (무료 Gmail 하루 약 500통). Render 무료 플랜은 SMTP 포트가 막혀 있어 아래 SMTP 중계 서버를 함께 설정해야 합니다.',
            ]))}

          ${card('4. 웹훅 — 반송 · 스팸 신고 · 수신거부 자동 반영', d.webhooks ? '아래 주소를 Brevo · Resend 웹훅 설정에 등록하면 반송 · 스팸 신고 · 수신거부가 발송내역과 영업정지 리스트에 자동 반영됩니다' : '웹훅 토큰을 먼저 만들어야 등록할 주소가 생깁니다', by('webhook'), testBtn('hookToken', d.webhooks ? '토큰 새로 만들기' : '웹훅 토큰 만들기'),
            d.webhooks ? `<div class="note" style="margin-top:12px">
              <div class="small"><b>Brevo</b> — Transactional › Settings › Webhooks (이벤트: delivered · hard bounce · soft bounce · blocked · invalid · spam · unsubscribed)</div>
              <code class="mono small" style="display:block;word-break:break-all;margin:4px 0 10px">${esc(d.webhooks.brevo)}</code>
              <div class="small"><b>Resend</b> — Webhooks › Add (이벤트: email.delivered · email.bounced · email.complained)</div>
              <code class="mono small" style="display:block;word-break:break-all;margin:4px 0">${esc(d.webhooks.resend)}</code>
              <div class="small muted" style="margin-top:8px">토큰을 새로 만들면 두 서비스에 등록한 주소도 다시 바꿔야 합니다. 반송(hard bounce) · 스팸 신고 · 수신거부는 영업정지 리스트에 자동 추가됩니다.</div></div>` : '')}

          ${card('5. 하이웍스 (회사 메일 발송)', '발송 경로를 hiworks로 두면 contact@weplatform.kr 계정으로 보냅니다. 로그인 아이디는 계정 전체 주소, 비밀번호는 하이웍스 메일 비밀번호(메일 전용 비밀번호를 쓰면 그것)를 넣어 주세요. 하이웍스는 해외 IP를 막아 아래 중계 서버(서울 리전)를 거쳐 보냅니다.', by('hiworks'))}
          ${card('SMTP 중계 서버 (Cloudflare Worker · 비상 발송용)', 'API 발송에는 필요 없습니다. Render 무료 플랜은 SMTP 포트가 막혀 있어 발송 경로를 gmail · hiworks로 바꿀 때만 이 중계 서버를 거칩니다', by('relay'))}
          ${card('네이버 검색 API', 'DB수집 › 네이버 플랫폼 수집에 사용 (네이버 개발자센터 › 애플리케이션 › 검색 API)', by('naver'), testBtn('testNaver', '네이버 API 테스트'))}
          ${card('구글 시트 연동', '영업정지 리스트 · 기광고주 시트 동기화 URL (시트 공유: 링크가 있는 모든 사용자)', by('sheets'), testBtn('testSheet', '시트 연결 테스트'))}

          ${(() => { const s = rs.status || {}; const sheetLink = `<a href="${esc(s.sheetUrl || field('REPLY_SHEET_URL').def || '#')}" target="_blank" rel="noopener">인입광고주 리스트 시트 ↗</a>`;
            const statusLine = s.configured
              ? `${s.hasToken ? '' : '<span class="tag warn">토큰 미설정</span> '}시트에 올린 ${fmt(s.sent)}건 · 대기 ${fmt(s.queued)}건 · 실패 <b${s.failed ? ' style="color:var(--bad)"' : ''}>${fmt(s.failed)}</b>건${s.lastResult ? ` · 마지막 전송: ${esc(s.lastResult)}` : ''}`
              : '<b>웹앱 주소가 설정되지 않았습니다</b> — 아래 안내대로 Apps Script 를 배포하고 주소를 넣어 주세요';
            const rows = (rs.recent || []).map(r => `<tr><td class="small muted">${esc(r.created_at || '')}</td><td>${esc(r.payload.기업명 || '')}</td><td>${esc(r.payload.성함 || '')}</td><td>${esc(r.payload.연락처 || '')}</td><td class="small">${esc((r.payload.문의내용 || '').slice(0, 60))}${(r.payload.문의내용 || '').length > 60 ? '…' : ''}</td><td>${r.status === 'sent' ? tag('완료', 'ok') : r.status === 'failed' ? tag('실패', 'bad') : tag('대기', 'info')}${r.error && r.status !== 'sent' ? `<div class="small muted" title="${esc(r.error)}">${esc(r.error.slice(0, 50))}</div>` : ''}</td></tr>`).join('');
            return card('회신 → 구글 시트 자동 정리', `발송한 메일에 회신이 오면 본문에서 <b>기업명 · 성함 · 연락처 · 홈페이지 · 월 예산 · 문의내용</b>을 뽑아 ${sheetLink} 에 자동으로 한 줄씩 추가합니다`, by('replysheet'),
              testBtn('testReplySheet', '웹앱 연결 테스트') + testBtn('flushReplySheet', '대기 건 지금 보내기') + (s.failed ? testBtn('retryReplySheet', '실패 건 다시 시도') : ''),
              `<div class="note ${s.configured ? '' : 'warn'}" style="margin-top:12px">${statusLine}</div>` +
              (rows ? `<div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>감지 시각</th><th>기업명</th><th>성함</th><th>연락처</th><th>문의내용</th><th>시트</th></tr></thead><tbody>${rows}</tbody></table></div>` : '') +
              ul([
                '<b>설정 방법</b>: 스프레드시트 열기 → 메뉴 <b>확장 프로그램 › Apps Script</b> → 프로젝트 폴더의 <code>scripts/reply-sheet.gs</code> 내용을 붙여 넣고 맨 위 <code>TOKEN</code> 값을 아무 긴 문자열로 바꿔 저장 → <b>배포 › 새 배포 › 웹 앱</b> (실행 주체: 나 · 액세스 권한: <b>모든 사용자</b>) → 생성된 <b>웹 앱 URL</b>(…/exec)과 토큰을 위 칸에 넣고 저장 → "웹앱 연결 테스트".',
                '회신 본문에 "성함: ○○○ / 연락처: 010-… / 홈페이지: … / 월 예산: …" 처럼 적혀 있으면 그대로 뽑고, 없으면 발송 당시 업체명 · 보낸 사람 이름 · 본문 속 전화번호 · 링크 · 금액 문장을 찾아 채웁니다. 못 찾은 칸은 비워 두므로 시트에서 보고 보완하면 됩니다. 연락처가 없으면 회신 이메일 주소를 넣습니다.',
                '"수신거부" 회신은 시트에 올리지 않고 영업정지 리스트로 갑니다. 같은 메일은 한 번만 올라가며, 전송이 실패하면 대기열에 남아 다음 수신 확인(5분 간격) 때 자동으로 다시 보냅니다.',
              ]));
          })()}

          <div class="inline"><button class="btn btn-primary" type="submit">설정 저장</button><button class="btn" type="button" id="apiReset">저장된 API 설정 모두 지우기</button><span class="small muted" id="setMsg"></span></div>
        </form>`;
      $('#apiReset', container).onclick = async () => {
        if (!confirm('이 화면에서 저장한 API 설정(Brevo · Resend 키, 메일 계정 · 비밀번호, 웹훅 토큰, 중계 서버, 네이버, 시트 등)을 모두 지웁니다.\n환경변수 값, 발송 내역, 업체 DB는 지워지지 않습니다. 계속할까요?')) return;
        try { const r = await api('/settings/reset', { method: 'POST', body: {} }); toast(`저장된 API 설정을 모두 지웠습니다 (${r.cleared}개 항목)`, 'ok'); WP.setMeta(await api('/meta')); WP.refreshPill(); draw(); } catch (err) { toast(err.message, 'bad'); }
      };

      $('#setForm', container).onsubmit = async (e) => {
        e.preventDefault();
        const body = Object.fromEntries(new FormData(e.target).entries());
        try { const r = await api('/settings', { method: 'PUT', body }); toast(`저장했습니다 (${r.saved.length}개 항목)`, 'ok'); WP.setMeta(await api('/meta')); WP.refreshPill(); draw(); } catch (err) { toast(err.message, 'bad'); }
      };
      const runTest = (btnId, fn) => { const btn = $('#' + btnId, container); if (!btn) return; btn.onclick = async () => {
        const msg = $('#' + btnId + 'Msg', container);
        btn.disabled = true; msg.textContent = '확인 중…'; msg.style.color = '';
        try { msg.textContent = await fn(); msg.style.color = 'var(--ok)'; } catch (err) { msg.textContent = '실패: ' + err.message; msg.style.color = 'var(--bad)'; }
        btn.disabled = false;
      }; };
      runTest('storeSave', async () => { const r = await api('/storage/save', { method: 'POST', body: {} }); WP.refreshPill(); toast(`보관소에 저장했습니다 (${when(r.lastSavedAt)})`, 'ok'); setTimeout(draw, 300); return ''; });
      runTest('testBrevo', async () => {
        const r = await api('/settings/test-brevo', { method: 'POST', body: {} });
        if (r.unverified) return 'Brevo 키 확인됨 — 제한(Restricted) 키라 계정·발신자 정보는 조회할 수 없습니다. 발송 권한이 있으면 발송은 됩니다. 확실히 하려면 Brevo › API Keys에서 Unrestricted 키를 만들어 넣으세요.';
        const sender = (r.senders || []).find(x => (x.email || '').toLowerCase() === (sm.from || '').toLowerCase());
        if (r.restricted) return `Brevo 연결 성공 (제한 키 — 트랜잭션 메일 권한 확인)${r.senders && r.senders.length ? (sender ? (sender.active ? ` · 발신자 ${sm.from} 인증됨` : ` · 발신자 ${sm.from} 미인증`) : ` · 발신자 목록에 ${sm.from} 없음`) : ''}`;
        const senderMsg = !r.senders || !r.senders.length ? '' : sender ? (sender.active ? ` · 발신자 ${sm.from} 인증됨` : ` · 발신자 ${sm.from} 미인증(Brevo에서 확인 필요)`) : ` · 발신자 목록에 ${sm.from} 없음 (Brevo › Senders에 추가)`;
        return `Brevo 연결 성공 — 계정 ${r.email || ''}${r.credits != null ? ` · 남은 크레딧 ${fmt(r.credits)}` : ''}${senderMsg}`;
      });
      runTest('testResend', async () => {
        const r = await api('/settings/test-resend', { method: 'POST', body: {} });
        if (r.restricted) return 'Resend 키 확인됨 — 발송 전용(Sending access) 키라 도메인 인증 상태는 조회할 수 없습니다. Resend › Domains에서 weplatform.kr 이 Verified 인지 확인하세요.';
        const dom = (sm.from || '').split('@')[1] || '';
        const found = (r.domains || []).find(x => x.name === dom);
        return `Resend 연결 성공 — 도메인 ${r.domains && r.domains.length ? r.domains.map(x => `${x.name}(${x.status})`).join(', ') : '없음'}${dom && !found ? ` · ${dom} 도메인을 Resend에 추가·인증해야 합니다` : found && found.status !== 'verified' ? ` · ${dom} 인증 미완료` : ''}`;
      });
      runTest('testInbox', async () => { const r = await api('/settings/test-inbox', { method: 'POST', body: {} }); return `Gmail 수신 로그인 성공 — 받은편지함 ${fmt(r.count)}통`; });
      runTest('testGmailSend', async () => { const r = await api('/settings/test-gmail-send', { method: 'POST', body: {} }); return r.message || `Gmail 발송 로그인 성공${r.mode === 'relay' ? ' (중계 서버 경유)' : ''}`; });
      runTest('hookToken', async () => {
        if (d.webhooks && !confirm('웹훅 토큰을 새로 만들면 Brevo · Resend에 등록한 웹훅 주소도 다시 바꿔야 합니다. 계속할까요?')) return '취소했습니다.';
        await api('/settings/webhook-token', { method: 'POST', body: {} }); setTimeout(draw, 300); return '토큰을 만들었습니다. 아래 주소를 Brevo · Resend에 등록하세요.';
      });
      runTest('testNaver', async () => { const r = await api('/settings/test-naver', { method: 'POST', body: { keyword: '화장품' } }); return `정상 — "화장품" 검색 결과 판매처 ${r.found}곳 (예: ${r.sample.map(x => x.name).join(', ')})`; });
      runTest('testSheet', async () => { const a = await api('/settings/test-sheet', { method: 'POST', body: { which: 'blocked' } }); const b = await api('/settings/test-sheet', { method: 'POST', body: { which: 'advertisers' } }); return `영업정지 시트 ${fmt(a.rows)}행 · 기광고주 시트 ${fmt(b.rows)}행 읽기 성공`; });
      runTest('testReplySheet', async () => { const r = await api('/settings/test-reply-sheet', { method: 'POST', body: {} }); return `연결 성공 — 시트 "${r.sheet || ''}" · 헤더 ${(r.header || []).join(' · ')} · 현재 ${fmt(r.rows || 0)}행`; });
      runTest('flushReplySheet', async () => { const r = await api('/reply-sheet/flush', { method: 'POST', body: {} }); setTimeout(draw, 300); if (r.skipped) return r.message; return r.failed ? `실패: ${r.message}` : `${fmt(r.sent)}건 전송 · 대기 ${fmt(r.pending)}건`; });
      runTest('retryReplySheet', async () => { const r = await api('/reply-sheet/flush', { method: 'POST', body: { retryFailed: true } }); setTimeout(draw, 300); if (r.skipped) return r.message; return r.failed ? `실패: ${r.message}` : `${fmt(r.sent)}건 전송 · 대기 ${fmt(r.pending)}건`; });
    };
    await draw();
  };
};
