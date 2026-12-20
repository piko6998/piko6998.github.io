(() => {
  "use strict";
  const API_BASE_VALUE = String(window.MOBITECH_CONFIG?.API_BASE_URL || "").trim();
  const localWebsite = ["localhost", "127.0.0.1"].includes(window.location.hostname);
  const localApi = localWebsite && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(API_BASE_VALUE);
  const API_BASE = (/^https:\/\//i.test(API_BASE_VALUE) || localApi) ? API_BASE_VALUE.replace(/\/+$/, "") : "";
  const API_BASE_INVALID = Boolean(API_BASE_VALUE && !API_BASE);
  const $ = id => document.getElementById(id);
  const state = {
    token: sessionStorage.getItem("mobitech_session") || "",
    phone: sessionStorage.getItem("mobitech_phone") || "",
    profile: null,
    requestList: [],
    staffList: [],
    selectedId: null,
    selectedRequest: null,
    isStaff: false,
    polling: null,
    toastTimer: null
  };
  const labels = {
    new: "Новая", in_review: "На рассмотрении", waiting_for_customer: "Ожидает клиента",
    estimated: "Оценка готова", accepted: "Принята", in_repair: "В ремонте",
    completed: "Завершена", cancelled: "Отменена"
  };
  const fmtDate = value => value ? new Date(value).toLocaleString("ru-RU", {dateStyle:"medium",timeStyle:"short"}) : "Не указано";
  const money = n => new Intl.NumberFormat("ru-RU").format(Number(n || 0)) + " ₽";
  const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  function toast(message, error=false) {
    const el=$("toast"); el.textContent=message; el.classList.remove("hidden");
    el.style.background=error?"#2b1515":"#eee"; el.style.color=error?"#ffd1d1":"#111";
    clearTimeout(state.toastTimer); state.toastTimer=setTimeout(()=>el.classList.add("hidden"),5200);
  }
  async function api(path, options={}) {
    if (!API_BASE) throw new Error("Сервер личного кабинета ещё не подключён.");
    const headers = {...(options.headers||{})};
    if (state.token) headers.Authorization = "Bearer " + state.token;
    if (options.body !== undefined && !(options.body instanceof FormData)) headers["Content-Type"]="application/json";
    const response=await fetch(API_BASE+path,{method:options.method||"GET",headers,body:options.body===undefined?undefined:options.body instanceof FormData?options.body:JSON.stringify(options.body)});
    const data=await response.json().catch(()=>({ok:false,message:"Сервер вернул некорректный ответ"}));
    if (!response.ok || data.ok===false) {
      if (response.status===401) {
        clearSession();
        showAuth();
      }
      const error=new Error(data.message||"Не удалось выполнить запрос");
      error.code=data.code; error.status=response.status; throw error;
    }
    return data;
  }
  function clearSession() {
    state.token=""; state.profile=null; state.selectedId=null; state.selectedRequest=null;
    sessionStorage.removeItem("mobitech_session"); sessionStorage.removeItem("mobitech_phone");
    if(state.polling) clearInterval(state.polling);
  }
  function showAuth() {
    $("dashboard").classList.add("hidden");
    $("authPanel").classList.remove("hidden");
    $("apiNotice").classList.add("hidden");
    $("codeFields").classList.add("hidden");
    $("nameField").classList.add("hidden");
    $("authSubmit").textContent="Получить код";
    $("authSubmit").disabled=false;
    $("changePhone").classList.add("hidden");
  }
  function showDashboard() {
    $("authPanel").classList.add("hidden");
    $("dashboard").classList.remove("hidden");
    $("apiNotice").classList.add("hidden");
  }
  function activatePanel(id) {
    document.querySelectorAll(".panel").forEach(panel=>panel.classList.toggle("active",panel.id===id));
    document.querySelectorAll(".nav-btn").forEach(btn=>btn.classList.toggle("active",btn.dataset.panel===id));
    if(id==="staffPanel") loadStaff().catch(e=>toast(e.message,true));
    if(id==="requestsPanel") loadRequests().catch(e=>toast(e.message,true));
  }
  function fillProfile() {
    const p=state.profile; if(!p) return;
    $("profileName").textContent=p.fullName||"Клиент";
    $("profilePhone").textContent=p.phone||"";
    $("profileEmail").textContent=p.email ? p.email+(p.emailVerified?" · подтверждена":" · не подтверждена") : "Почта не добавлена";
    $("profileFullName").value=p.fullName||"";
    $("profilePhoneInput").value=p.phone||"";
    $("emailAddress").value=p.email||"";
    $("emailStatus").textContent=p.emailVerified?"Почта подтверждена. На неё будут приходить уведомления о новых сообщениях мастера.":p.email?"Почта добавлена, но ещё не подтверждена.":"Почту можно добавить в любое время.";
    state.isStaff=["technician","admin"].includes(p.role);
    $("staffNav").classList.toggle("hidden",!state.isStaff);
  }
  function requestCard(item, staff=false) {
    const id=esc(item.id);
    const title=esc([item.service,item.device,item.model].filter(Boolean).join(" · ")||"Заявка на ремонт");
    const customer=staff?'<div class="request-meta">'+esc(item.customer_name||"Клиент")+' · '+esc(item.customer_phone||"")+'</div>':"";
    const price=item.estimate_min_rub!=null?'<div class="request-meta">Оценка: '+money(item.estimate_min_rub)+' – '+money(item.estimate_max_rub)+'</div>':"";
    return '<button class="request-card" type="button" data-request-id="'+id+'"><span><span class="request-title">'+title+'</span><span class="request-meta">Создана: '+esc(fmtDate(item.created_at))+'</span>'+customer+price+'</span><span class="status">'+esc(labels[item.status]||item.status||"Статус не указан")+'</span></button>';
  }
  async function loadRequests() {
    if(state.isStaff) {
      // Для мастера личный список заявок остаётся доступен, а полный список находится в отдельном разделе.
    }
    const data=await api("/v1/requests");
    state.requestList=data.requests||[];
    $("requestList").innerHTML=state.requestList.length?state.requestList.map(item=>requestCard(item)).join(""):'<div class="list-empty">Заявок пока нет.<br>Создайте первую заявку — она появится здесь.</div>';
    bindRequestCards($("requestList"));
  }
  function bindRequestCards(root) {
    root.querySelectorAll("[data-request-id]").forEach(button=>button.addEventListener("click",()=>openRequest(button.dataset.requestId)));
  }
  async function loadStaff() {
    if(!state.isStaff) return;
    const data=await api("/v1/staff/requests");
    state.staffList=data.requests||[];
    $("staffList").innerHTML=state.staffList.length?state.staffList.map(item=>requestCard(item,true)).join(""):'<div class="list-empty">Новых заявок пока нет.</div>';
    bindRequestCards($("staffList"));
  }
  async function openRequest(id) {
    try {
      state.selectedId=id;
      const data=await api("/v1/requests/"+encodeURIComponent(id));
      state.selectedRequest=data.request;
      const r=data.request;
      $("detailTitle").textContent="Заявка · "+String(r.id).slice(0,8).toUpperCase();
      const estimate=r.estimate_min_rub!=null
        ?'<div id="estimateDisplay" class="estimate-box"><div class="detail-label">Предварительная стоимость</div><div class="price">'+money(r.estimate_min_rub)+' – '+money(r.estimate_max_rub)+'</div><div class="muted">'+esc(r.estimate_note||"Итоговая стоимость может измениться после диагностики.")+'</div></div>'
        :'<div id="estimateDisplay" class="estimate-box"><div class="detail-label">Стоимость</div><div class="muted">Мастер ещё не подготовил предварительную оценку. Она появится здесь после диагностики.</div></div>';
      const photoHtml=(data.photos||[]).length?'<div class="photos">'+(data.photos||[]).map((p,i)=>'<a href="#" class="photo-link" data-photo-id="'+esc(p.id)+'">Фото '+(i+1)+' · открыть</a>').join("")+'</div>':'<div class="muted">Фотографии не приложены.</div>';
      const customerHtml=state.isStaff&&data.customer
        ? '<div class="detail-item" style="grid-column:1/-1"><span class="detail-label">Клиент</span><div class="detail-value">'+esc(data.customer.full_name)+' · '+esc(data.customer.phone_e164)+(data.customer.email?' · '+esc(data.customer.email):'')+'</div></div>'
        : "";
      $("detailContent").innerHTML=estimate+customerHtml+
        '<div class="detail-grid">'+
        '<div class="detail-item"><span class="detail-label">Услуга</span><div class="detail-value">'+esc(r.service)+'</div></div>'+
        '<div class="detail-item"><span class="detail-label">Устройство</span><div class="detail-value">'+esc([r.device,r.model].filter(Boolean).join(" · ")||"Не указано")+'</div></div>'+
        '<div class="detail-item"><span class="detail-label">Статус</span><div id="requestStatusDisplay" class="detail-value">'+esc(labels[r.status]||r.status)+'</div></div>'+
        '<div class="detail-item"><span class="detail-label">Дата создания</span><div class="detail-value">'+esc(fmtDate(r.created_at))+'</div></div>'+
        '<div class="detail-item"><span class="detail-label">Желаемая дата визита</span><div class="detail-value">'+esc(r.scheduled_at?fmtDate(r.scheduled_at):"Не указана")+'</div></div>'+
        '<div class="detail-item" style="grid-column:1/-1"><span class="detail-label">Описание неисправности</span><div class="detail-value">'+esc(r.issue_description)+'</div></div>'+
        '</div><div class="divider"></div><h3>Фотографии</h3>'+photoHtml;
      $("detailContent").querySelectorAll("[data-photo-id]").forEach(link=>link.addEventListener("click",async ev=>{
        ev.preventDefault();
        const popup=window.open("about:blank","_blank");
        if(popup) popup.opener=null;
        try {
          const result=await api("/v1/requests/"+encodeURIComponent(id)+"/photos/"+encodeURIComponent(link.dataset.photoId)+"/view-url");
          if(popup) popup.location.href=result.url;
          else toast("Браузер заблокировал новое окно. Разрешите открытие вкладок и повторите попытку.",true);
        } catch(e) {
          if(popup) popup.close();
          toast(e.message,true);
        }
      }));
      $("staffControls").classList.toggle("hidden",!state.isStaff);
      if(state.isStaff) {
        $("staffStatus").value=r.status||"new";
        $("estimateMin").value=r.estimate_min_rub??"";
        $("estimateMax").value=r.estimate_max_rub??"";
        $("estimateNote").value=r.estimate_note||"";
      }
      await loadMessages(id);
      activatePanel("detailPanel");
      await api("/v1/requests/"+encodeURIComponent(id)+"/read",{method:"POST",body:{}});
      if(state.polling) clearInterval(state.polling);
      state.polling=setInterval(()=>{loadMessages(id).catch(()=>{});refreshSelectedRequest(id).catch(()=>{});},12000);
    } catch(e){toast(e.message,true);}
  }
  async function refreshSelectedRequest(id) {
    if (state.selectedId !== id) return;
    const data = await api("/v1/requests/" + encodeURIComponent(id));
    if (state.selectedId !== id) return;
    const r = data.request;
    state.selectedRequest = r;
    const status = $("requestStatusDisplay");
    if (status) status.textContent = labels[r.status] || r.status || "Не указан";
    const estimate = $("estimateDisplay");
    if (estimate) {
      estimate.innerHTML = r.estimate_min_rub != null
        ? '<div class="detail-label">Предварительная стоимость</div><div class="price">' + money(r.estimate_min_rub) + ' – ' + money(r.estimate_max_rub) + '</div><div class="muted">' + esc(r.estimate_note || "Итоговая стоимость может измениться после диагностики.") + '</div>'
        : '<div class="detail-label">Стоимость</div><div class="muted">Мастер ещё не подготовил предварительную оценку. Она появится здесь после диагностики.</div>';
    }
  }

  async function loadMessages(id) {
    const data=await api("/v1/requests/"+encodeURIComponent(id)+"/messages");
    const box=$("messagesBox");
    const nearBottom=box.scrollHeight-box.scrollTop-box.clientHeight<60;
    box.innerHTML=(data.messages||[]).length?(data.messages||[]).map(msg=>{
      const mine=state.profile&&(msg.sender_name===state.profile.fullName&&((state.isStaff&&msg.sender_role!=="customer")||(!state.isStaff&&msg.sender_role==="customer")));
      return '<div class="message '+(mine?"mine":"")+'"><div class="message-meta">'+esc(msg.sender_name|| (msg.sender_role==="customer"?"Клиент":"Мастер"))+' · '+esc(fmtDate(msg.created_at))+'</div><div class="message-body">'+esc(msg.body)+'</div></div>';
    }).join(""):'<div class="muted">Пока сообщений нет. Напишите мастеру, если хотите уточнить детали.</div>';
    if(nearBottom) box.scrollTop=box.scrollHeight;
  }
  async function submitAuth(event) {
    event.preventDefault();
    if (!$("privacyAccepted").checked) return toast("Перед входом подтвердите ознакомление с политикой обработки данных.",true);
    const phone=$("phone").value.trim();
    if(!$("codeFields").classList.contains("hidden")) {
      const code=$("otpCode").value.trim();
      const fullName=$("fullName").value.trim();
      $("authSubmit").disabled=true;
      try {
        const payload={phone,code,privacyAccepted:true}; if(fullName) payload.fullName=fullName;
        const data=await api("/v1/auth/otp/verify",{method:"POST",body:payload});
        state.token=data.token; state.phone=phone;
        sessionStorage.setItem("mobitech_session",state.token);
        sessionStorage.setItem("mobitech_phone",phone);
        await initialiseDashboard();
        toast("Вы успешно вошли в личный кабинет.");
      } catch(e) {
        if(e.code==="NAME_REQUIRED") {$("nameField").classList.remove("hidden");$("fullName").focus();toast("Для первого входа укажите имя.");}
        else toast(e.message,true);
      } finally {$("authSubmit").disabled=false;}
    } else {
      $("authSubmit").disabled=true;
      try {
        await api("/v1/auth/otp/start",{method:"POST",body:{phone,privacyAccepted:true}});
        $("codeFields").classList.remove("hidden");
        $("changePhone").classList.remove("hidden");
        $("authSubmit").textContent="Войти";
        $("otpCode").required=true;$("otpCode").focus();
        toast("Код отправлен. Проверьте SMS.");
      } catch(e){toast(e.message,true);}
      finally{$("authSubmit").disabled=false;}
    }
  }
  async function initialiseDashboard() {
    const [me]=await Promise.all([api("/v1/me")]);
    state.profile=me.profile;
    fillProfile();
    showDashboard();
    await loadRequests();
    activatePanel("requestsPanel");
  }
  async function uploadPhotos(requestId, files) {
    for(const file of files) {
      const upload=await api("/v1/requests/"+encodeURIComponent(requestId)+"/photos/upload-url",{method:"POST",body:{contentType:file.type,sizeBytes:file.size}});
      const put=await fetch(upload.uploadUrl,{method:"PUT",headers:upload.requiredHeaders,body:file});
      if(!put.ok) throw new Error("Не удалось загрузить фото «"+file.name+"».");
      await api("/v1/requests/"+encodeURIComponent(requestId)+"/photos/complete",{method:"POST",body:{photoId:upload.photoId,contentType:file.type,sizeBytes:file.size}});
    }
  }
  async function submitRequest(event) {
    event.preventDefault();
    const files=Array.from($("photos").files||[]);
    const allowed=["image/jpeg","image/png","image/webp"];
    if(files.length>5) return toast("Можно прикрепить не более пяти фотографий.",true);
    if(files.some(f=>!allowed.includes(f.type)||f.size>8*1024*1024)) return toast("Фото должны быть JPG, PNG или WebP размером до 8 МБ каждое.",true);
    const button=$("createRequestBtn"); button.disabled=true; button.textContent="Отправка…";
    try {
      const scheduled=$("scheduledAt").value;
      const payload={service:$("service").value,device:$("device").value,model:$("model").value.trim(),issueDescription:$("issue").value.trim()};
      if(scheduled) payload.scheduledAt=new Date(scheduled).toISOString();
      const data=await api("/v1/requests",{method:"POST",body:payload});
      let photoWarning="";
      if(files.length) {
        try { await uploadPhotos(data.request.id,files); }
        catch(e){photoWarning=" Загрузка фото не завершена: "+e.message;}
      }
      $("requestForm").reset();
      await loadRequests(); await openRequest(data.request.id);
      toast(photoWarning ? "Заявка создана."+photoWarning : "Заявка создана.",Boolean(photoWarning));
    } catch(e){toast(e.message,true);}
    finally{button.disabled=false;button.textContent="Отправить заявку";}
  }
  async function saveProfile(event) {
    event.preventDefault();
    try {
      const data=await api("/v1/me",{method:"PATCH",body:{fullName:$("profileFullName").value.trim()}});
      state.profile=data.profile;fillProfile();toast("Имя сохранено.");
    } catch(e){toast(e.message,true);}
  }
  async function startEmail() {
    try {
      const email=$("emailAddress").value.trim();
      const data=await api("/v1/me/email/start",{method:"POST",body:{email}});
      toast(data.message||"Код отправлен на почту.");
    } catch(e){toast(e.message,true);}
  }
  async function verifyEmail(event) {
    event.preventDefault();
    try {
      const data=await api("/v1/me/email/verify",{method:"POST",body:{email:$("emailAddress").value.trim(),code:$("emailCode").value.trim()}});
      state.profile=data.profile;fillProfile();toast("Почта подтверждена. Уведомления включены.");
    } catch(e){toast(e.message,true);}
  }
  async function sendMessage(event) {
    event.preventDefault();
    const body=$("messageText").value.trim(); if(!body||!state.selectedId) return;
    const button=$("messageForm").querySelector("button");button.disabled=true;
    try {
      await api("/v1/requests/"+encodeURIComponent(state.selectedId)+"/messages",{method:"POST",body:{body}});
      $("messageText").value="";await loadMessages(state.selectedId);
    } catch(e){toast(e.message,true);}
    finally{button.disabled=false;}
  }
  async function saveStatus() {
    if(!state.selectedId) return;
    try {
      await api("/v1/staff/requests/"+encodeURIComponent(state.selectedId)+"/status",{method:"PATCH",body:{status:$("staffStatus").value}});
      toast("Статус обновлён.");await openRequest(state.selectedId);await loadStaff();
    } catch(e){toast(e.message,true);}
  }
  async function saveEstimate() {
    if(!state.selectedId) return;
    const minRub=Number($("estimateMin").value),maxRub=Number($("estimateMax").value);
    if($("estimateMin").value===""||$("estimateMax").value==="") return toast("Укажите обе границы стоимости.",true);
    if(!Number.isInteger(minRub)||!Number.isInteger(maxRub)||minRub<0||maxRub<minRub) return toast("Проверьте диапазон стоимости.",true);
    try {
      await api("/v1/staff/requests/"+encodeURIComponent(state.selectedId)+"/estimate",{method:"PATCH",body:{minRub,maxRub,note:$("estimateNote").value.trim(),status:"estimated"}});
      toast("Оценка отправлена клиенту.");await openRequest(state.selectedId);await loadStaff();
    } catch(e){toast(e.message,true);}
  }
  async function logout() {
    try {await api("/v1/auth/logout",{method:"POST",body:{}});} catch(e) { /* локальная сессия всё равно удаляется */ }
    clearSession();$("dashboard").classList.add("hidden");showAuth();toast("Вы вышли из аккаунта.");
  }
  function bind() {
    $("authForm").addEventListener("submit",submitAuth);
    $("changePhone").addEventListener("click",()=>{ $("codeFields").classList.add("hidden");$("nameField").classList.add("hidden");$("changePhone").classList.add("hidden");$("authSubmit").textContent="Получить код";$("otpCode").value="";$("otpCode").required=false; });
    document.querySelectorAll(".nav-btn").forEach(btn=>btn.addEventListener("click",()=>activatePanel(btn.dataset.panel)));
    $("logoutBtn").addEventListener("click",logout);
    $("refreshRequests").addEventListener("click",()=>loadRequests().catch(e=>toast(e.message,true)));
    $("refreshStaff").addEventListener("click",()=>loadStaff().catch(e=>toast(e.message,true)));
    $("requestForm").addEventListener("submit",submitRequest);
    $("profileForm").addEventListener("submit",saveProfile);
    $("sendEmailCode").addEventListener("click",startEmail);
    $("emailForm").addEventListener("submit",verifyEmail);
    $("messageForm").addEventListener("submit",sendMessage);
    $("backToRequests").addEventListener("click",()=>{if(state.polling)clearInterval(state.polling);activatePanel(state.isStaff?"staffPanel":"requestsPanel");});
    $("saveStatus").addEventListener("click",saveStatus);
    $("saveEstimate").addEventListener("click",saveEstimate);
  }
  async function boot() {
    bind();
    if(API_BASE_INVALID) {
      $("apiNotice").textContent="Адрес сервера указан некорректно. Для защиты данных API личного кабинета должен использовать HTTPS. Данные не отправляются.";
      $("apiNotice").classList.remove("hidden");
      return;
    }
    if(!API_BASE) {
      $("apiNotice").textContent="Интерфейс личного кабинета подготовлен, но серверная часть ещё не развёрнута. До подключения API вход, отправка заявок и загрузка фотографий отключены — данные никуда не отправляются.";
      $("apiNotice").classList.remove("hidden");
      return;
    }
    if(!state.token) return showAuth();
    try {await initialiseDashboard();}
    catch(e){clearSession();showAuth();toast("Сессия завершилась. Войдите снова.");}
  }
  boot();
})();
