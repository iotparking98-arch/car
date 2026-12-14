let currentState = null;
let activePaySlotId = null;
let ultrasonicPopupShown = false;
let exitAutoCloseTimer = null;
let currentAuth = null; // { username, role, name }
let soundEnabled = true;
let lastBuzzerSeq = 0;
let audioCtx = null;

const el = (id) => document.getElementById(id);

function playBuzzer(pattern) {
  if (!soundEnabled || !pattern || pattern === 'NONE') return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  const tunes = {
    ULTRASONIC_ALERT: [
      { freq: 880, dur: 0.1, delay: 0, type: 'sine' },
      { freq: 880, dur: 0.1, delay: 0.16, type: 'sine' },
    ],
    ENTRY_OPEN: [
      { freq: 523.25, dur: 0.11, delay: 0, type: 'triangle' },
      { freq: 659.25, dur: 0.11, delay: 0.12, type: 'triangle' },
      { freq: 783.99, dur: 0.18, delay: 0.24, type: 'triangle' },
    ],
    SLOT_PARKED: [
      { freq: 660, dur: 0.14, delay: 0, type: 'sine' },
    ],
    LOT_FULL: [
      { freq: 220, dur: 0.18, delay: 0, type: 'sawtooth' },
      { freq: 165, dur: 0.26, delay: 0.22, type: 'sawtooth' },
    ],
    EXIT_PAID: [
      { freq: 523.25, dur: 0.1, delay: 0, type: 'triangle' },
      { freq: 659.25, dur: 0.1, delay: 0.11, type: 'triangle' },
      { freq: 783.99, dur: 0.1, delay: 0.22, type: 'triangle' },
      { freq: 1046.5, dur: 0.24, delay: 0.33, type: 'triangle' },
    ],
    SERVO_TOGGLE: [
      { freq: 440, dur: 0.08, delay: 0, type: 'square' },
    ],
  };

  const notes = tunes[pattern] || tunes.SERVO_TOGGLE;
  const now = audioCtx.currentTime;
  notes.forEach((n) => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = n.type;
    osc.frequency.setValueAtTime(n.freq, now + n.delay);
    gain.gain.setValueAtTime(0.14, now + n.delay);
    gain.gain.exponentialRampToValueAtTime(0.001, now + n.delay + n.dur);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now + n.delay);
    osc.stop(now + n.delay + n.dur);
  });
}

function applyAuth(auth) {
  currentAuth = auth;
  if (auth) {
    localStorage.setItem('smartpark_auth', JSON.stringify(auth));
    el('loginOverlay').classList.add('hidden');
    el('landingPage').classList.add('hidden');
    el('appShell').classList.remove('hidden');
    const isAdmin = auth.role === 'admin';
    document.body.classList.toggle('is-admin', isAdmin);
    el('userDashboard').classList.toggle('hidden', isAdmin);
    const badge = el('roleBadge');
    badge.textContent = isAdmin ? '🛡 Admin' : `🚗 ${auth.plate}`;
    badge.className = `role-badge ${isAdmin ? 'admin' : ''}`;
    el('btnLogout').classList.remove('hidden');
    if (currentState) renderState(currentState);
  } else {
    localStorage.removeItem('smartpark_auth');
    document.body.classList.remove('is-admin');
    el('userDashboard').classList.add('hidden');
    el('appShell').classList.add('hidden');
    el('landingPage').classList.remove('hidden');
    el('roleBadge').classList.add('hidden');
    el('btnLogout').classList.add('hidden');
    el('loginOverlay').classList.add('hidden');
  }
}

async function performAdminLogin(username, password) {
  const res = await api('/api/login', 'POST', { mode: 'admin', username, password });
  applyAuth({ username: res.username, role: 'admin', name: res.name });
  el('loginError').classList.add('hidden');
  showToast(`Signed in as ${res.name}`);
}

async function performVehicleLogin(plate, vehicleType) {
  const res = await api('/api/login', 'POST', { mode: 'vehicle', plate });
  applyAuth({ role: 'user', plate: res.plate, vehicleType: vehicleType || 'Car / Private Taxi', name: res.plate });
  showToast(`Welcome, ${res.plate}`);
}

function formatDuration(sec) {
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function showToast(msg) {
  const toast = el('toast');
  toast.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.add('hidden'), 3500);
}

function openModal(id) {
  el(id).classList.remove('hidden');
}

function triggerCarEntryAnimation() {
  const runner = el('entryCarRunner');
  if (!runner) return;
  runner.classList.add('hidden');
  void runner.offsetWidth; // force reflow to restart CSS animation
  runner.classList.remove('hidden');
  clearTimeout(runner._timer);
  runner._timer = setTimeout(() => runner.classList.add('hidden'), 1500);
}

function triggerCarExitAnimation() {
  const runner = el('exitCarRunner');
  if (!runner) return;
  runner.classList.add('hidden');
  void runner.offsetWidth;
  runner.classList.remove('hidden');
  clearTimeout(runner._timer);
  runner._timer = setTimeout(() => runner.classList.add('hidden'), 1500);
}

function closeModal(id) {
  el(id).classList.add('hidden');
}

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
});

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error || 'Request failed');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function carSvgMarkup() {
  return `
    <svg class="car-svg" viewBox="0 0 80 48" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="6" y="10" width="68" height="28" rx="9" fill="#ef4444" stroke="#fca5a5" stroke-width="2"/>
      <rect x="20" y="14" width="34" height="20" rx="5" fill="#1e293b"/>
      <rect x="24" y="16" width="12" height="16" rx="2" fill="#38bdf8" opacity="0.65"/>
      <rect x="40" y="16" width="10" height="16" rx="2" fill="#38bdf8" opacity="0.5"/>
      <circle cx="10" cy="15" r="2.5" fill="#fef08a"/>
      <circle cx="10" cy="33" r="2.5" fill="#fef08a"/>
      <circle cx="71" cy="15" r="2" fill="#fca5a5"/>
      <circle cx="71" cy="33" r="2" fill="#fca5a5"/>
    </svg>
  `;
}

function renderSlots(slots) {
  const topRow = el('rowTop');
  const bottomRow = el('rowBottom');
  topRow.innerHTML = '';
  bottomRow.innerHTML = '';

  slots.forEach((slot) => {
    const card = document.createElement('div');
    card.className = `slot-card ${slot.irOccupied ? 'occupied' : 'free'}`;
    card.dataset.slotId = slot.id;

    if (slot.irOccupied) {
      card.innerHTML = `
        <div class="slot-top">
          <span class="slot-name">${slot.name}</span>
          <span class="ir-pill"><span class="ir-led"></span> IR: OCCUPIED</span>
        </div>
        <div class="slot-visual">${carSvgMarkup()}</div>
        <div class="slot-info">
          <div class="slot-plate">${slot.vehicle?.plate || 'CAR'}</div>
          <div class="slot-timer-row">
            <span class="slot-timer" data-since="${slot.occupiedSince}">${formatDuration(slot.durationSec)}</span>
            <span class="slot-fee">₹${slot.currentAmount}</span>
          </div>
        </div>
        <button class="slot-btn slot-btn-pay" data-pay-slot="${slot.id}">
          Exit &amp; Pay (Razorpay)
        </button>
      `;
    } else {
      card.innerHTML = `
        <div class="slot-top">
          <span class="slot-name">${slot.name}</span>
          <span class="ir-pill"><span class="ir-led"></span> IR: EMPTY</span>
        </div>
        <div class="slot-visual">
          <div class="free-label">AVAILABLE</div>
        </div>
        <div class="slot-info">
          <div style="color: var(--muted);">Ready for parking</div>
        </div>
        <button class="slot-btn slot-btn-park" data-toggle-slot="${slot.id}">
          Park Car (Trigger IR)
        </button>
      `;
    }

    if (slot.row === 'top') {
      topRow.appendChild(card);
    } else {
      bottomRow.appendChild(card);
    }
  });

  // Attach slot button handlers
  document.querySelectorAll('[data-toggle-slot]').forEach((btn) => {
    btn.addEventListener('click', () => handleToggleSlot(Number(btn.dataset.toggleSlot)));
  });
  document.querySelectorAll('[data-pay-slot]').forEach((btn) => {
    btn.addEventListener('click', () => openPayModal(Number(btn.dataset.paySlot)));
  });
}

function renderRecords(records) {
  const tbody = el('recordsBody');
  el('recordCount').textContent = `${records.length} record${records.length === 1 ? '' : 's'}`;
  if (!records.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-row">No completed exits yet.</td></tr>';
    return;
  }

  tbody.innerHTML = records
    .slice(0, 20)
    .map((r) => {
      const timeStr = new Date(r.exitTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return `
        <tr>
          <td><strong>${r.plate}</strong></td>
          <td>${r.slotName}</td>
          <td>${formatDuration(r.durationSec)}</td>
          <td class="text-amber"><strong>₹${r.amount}</strong></td>
          <td><code>${r.paymentId}</code></td>
          <td>${timeStr}</td>
        </tr>
      `;
    })
    .join('');
}

function renderState(state) {
  currentState = state;

  // Play website buzzer tune whenever backend buzzer seq advances
  if (state.buzzer && state.buzzer.seq > lastBuzzerSeq) {
    if (lastBuzzerSeq !== 0 || state.buzzer.timestamp > Date.now() - 4000) {
      playBuzzer(state.buzzer.pattern);
    }
    lastBuzzerSeq = state.buzzer.seq;
  }

  // KPIs
  el('kpiFree').textContent = `${state.freeCount} / 8`;
  el('kpiOccupied').textContent = `${state.occupiedCount} / 8`;
  el('kpiUltrasonic').textContent = `${state.ultrasonicDistance} cm`;
  el('kpiServos').textContent = `${state.entryServo} / ${state.exitServo}`;
  el('kpiRevenue').textContent = `₹${state.totalRevenue}`;

  // Ultrasonic visual
  const ultraBox = el('ultrasonicBox');
  el('ultrasonicBadge').textContent = `${state.ultrasonicDistance} cm`;
  el('ultrasonicSlider').value = state.ultrasonicDistance;
  el('sliderVal').textContent = `${state.ultrasonicDistance} cm`;
  if (state.ultrasonicDistance < 30) {
    ultraBox.classList.add('alert-active');
    el('sliderStatus').textContent = 'Car Detected!';
    el('sliderStatus').style.color = '#f59e0b';
  } else {
    ultraBox.classList.remove('alert-active');
    el('sliderStatus').textContent = 'Clear';
    el('sliderStatus').style.color = '#94a3b8';
  }

  // Entry & Exit Servos
  const entryGate = el('entryGateVisual');
  el('entryServoStatus').textContent = state.entryServo;
  entryGate.classList.toggle('open', state.entryServo === 'OPEN');

  const exitGate = el('exitGateVisual');
  el('exitServoStatus').textContent = state.exitServo;
  exitGate.classList.toggle('open', state.exitServo === 'OPEN');

  // Incoming banner
  const banner = el('incomingBanner');
  if (state.incomingCar) {
    el('incomingCarText').textContent = `${state.incomingCar.plate} (${state.incomingCar.owner})`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  renderSlots(state.slots);
  renderRecords(state.records);
  if (currentAuth && currentAuth.role === 'user') {
    renderUserPortal(state);
  }

  // Trigger popup if ultrasonic < 30 cm from IoT hardware (only in Admin or when User is not parked)
  if (currentAuth && state.ultrasonicDistance < 30 && !ultrasonicPopupShown) {
    ultrasonicPopupShown = true;
    if (currentAuth.role === 'admin') {
      triggerUltrasonicPopup();
    } else {
      const mySlot = state.slots.find((s) => s.irOccupied && s.vehicle?.plate === currentAuth.plate);
      if (!mySlot) {
        triggerUltrasonicPopup(currentAuth.plate, currentAuth.vehicleType);
      }
    }
  } else if (state.ultrasonicDistance >= 30) {
    ultrasonicPopupShown = false;
  }
}

function renderUserPortal(state) {
  const plate = currentAuth.plate;
  el('userPlateTitle').textContent = plate;

  const regVeh = state.vehicles ? state.vehicles[plate] : null;
  const walletBal = regVeh ? regVeh.walletBalance : 0;
  el('userWalletBadge').textContent = `Wallet: ₹${walletBal}`;

  const mySlot = state.slots.find((s) => s.irOccupied && s.vehicle?.plate === plate);
  const badge = el('userParkBadge');
  const parkedBox = el('userParkedDetails');
  const notParkedBox = el('userNotParkedDetails');

  if (mySlot) {
    badge.textContent = `Parked in ${mySlot.name}`;
    badge.className = 'user-park-badge parked';
    parkedBox.classList.remove('hidden');
    notParkedBox.classList.add('hidden');

    el('userSlotName').textContent = mySlot.name;
    el('userVehicleType').textContent = mySlot.vehicle?.vehicleType || 'Car / Private Taxi';
    el('userTimer').textContent = formatDuration(mySlot.durationSec);
    el('userTimer').dataset.since = mySlot.occupiedSince;
    el('userFee').textContent = `₹${mySlot.currentAmount}`;
    el('btnUserPayExit').onclick = () => openPayModal(mySlot.id);
  } else {
    badge.textContent = state.isFull ? 'Lot Full' : `${state.freeCount} / 8 Free`;
    badge.className = `user-park-badge ${state.isFull ? '' : 'free'}`;
    parkedBox.classList.add('hidden');
    notParkedBox.classList.remove('hidden');

    el('userAvailabilityText').textContent = state.isFull
      ? 'All 8 parking slots are currently occupied. Please wait for a slot to free up.'
      : `${state.freeCount} parking slot(s) available. Click "Enter Parking Lot" or select any green slot below to park ${plate}.`;
    el('btnUserEnter').disabled = state.isFull;
  }

  // Privacy-safe 4x4 slot map for User
  const grid = el('userSlotsGrid');
  grid.innerHTML = '';
  state.slots.forEach((slot) => {
    const tile = document.createElement('div');
    const isMine = slot.irOccupied && slot.vehicle?.plate === plate;
    if (isMine) {
      tile.className = 'user-slot-tile mine';
      tile.innerHTML = `<strong>${slot.name}</strong><span>YOUR CAR</span>`;
    } else if (!slot.irOccupied) {
      tile.className = 'user-slot-tile free';
      tile.innerHTML = `<strong>${slot.name}</strong><span>AVAILABLE</span>`;
      if (!mySlot) {
        tile.title = `Park ${plate} in ${slot.name}`;
        tile.addEventListener('click', () => parkUserVehicleInSlot(slot.id));
      }
    } else {
      tile.className = 'user-slot-tile occupied';
      tile.innerHTML = `<strong>${slot.name}</strong><span>OCCUPIED</span>`;
    }
    grid.appendChild(tile);
  });

  // User's own payment receipts only
  const myRecords = state.records.filter((r) => r.plate === plate);
  el('userRecordCount').textContent = `${myRecords.length} receipt${myRecords.length === 1 ? '' : 's'}`;
  const tbody = el('userRecordsBody');
  if (!myRecords.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-row">No receipts for your vehicle yet.</td></tr>';
  } else {
    tbody.innerHTML = myRecords
      .map((r) => {
        const timeStr = new Date(r.exitTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        return `
          <tr>
            <td><strong>${r.slotName}</strong></td>
            <td>${r.vehicleType || 'Car / Private Taxi'}</td>
            <td>${formatDuration(r.durationSec)}</td>
            <td class="text-amber"><strong>₹${r.amount}</strong></td>
            <td><code>${r.paymentId}</code></td>
            <td>${timeStr}</td>
          </tr>
        `;
      })
      .join('');
  }
}

async function collectAdvanceViaRazorpay(plate, owner = '') {
  const keyId = currentState?.razorpayKeyId;
  if (keyId && typeof window.Razorpay === 'function') {
    const orderInfo = await api('/api/razorpay/advance-order', 'POST', { plate });
    return new Promise((resolve, reject) => {
      const options = {
        key: orderInfo.keyId || keyId,
        amount: orderInfo.amount || 10000,
        currency: orderInfo.currency || 'INR',
        name: 'SmartPark IoT',
        description: `₹100 Registration Advance for ${plate}`,
        handler: (response) => resolve(response),
        prefill: { name: owner || plate },
        theme: { color: '#2563eb' },
        modal: { ondismiss: () => reject(new Error('Advance payment cancelled')) },
      };
      if (orderInfo.orderId) options.order_id = orderInfo.orderId;
      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', (resp) => reject(new Error(resp.error?.description || 'Payment failed')));
      rzp.open();
    });
  }
  return { razorpay_payment_id: `adv_demo_${Math.random().toString(36).slice(2, 10)}` };
}

async function parkUserVehicleInSlot(slotId) {
  if (!currentAuth || currentAuth.role !== 'user') return;
  try {
    const res = await api('/api/entry', 'POST', {
      plate: currentAuth.plate,
      vehicleType: currentAuth.vehicleType || 'Car / Private Taxi',
      slotId,
    });
    renderState(res.state);
    triggerCarEntryAnimation();
    showToast(res.message);
  } catch (err) {
    if (err.status === 409) openModal('fullModal');
    else if (err.status === 402) {
      try {
        const payResp = await collectAdvanceViaRazorpay(currentAuth.plate);
        const retry = await api('/api/entry', 'POST', {
          plate: currentAuth.plate,
          vehicleType: currentAuth.vehicleType || 'Car / Private Taxi',
          slotId,
          advancePaid: true,
          advancePaymentId: payResp.razorpay_payment_id,
        });
        renderState(retry.state);
        triggerCarEntryAnimation();
        showToast(retry.message);
      } catch (payErr) {
        showToast(payErr.message);
      }
    } else showToast(err.message);
  }
}

function triggerUltrasonicPopup(prefillPlate = '', prefillType = '') {
  if (!currentState) return;
  if (currentState.isFull) {
    openModal('fullModal');
    return;
  }
  if (prefillPlate) el('plateInput').value = prefillPlate;
  if (prefillType) el('typeInput').value = prefillType;
  // Populate available slots in dropdown
  const select = el('slotSelect');
  select.innerHTML = '<option value="">Drive in &amp; detect via IR sensor</option>';
  currentState.slots
    .filter((s) => !s.irOccupied)
    .forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = `Auto-Park in ${s.name}`;
      select.appendChild(opt);
    });
  openModal('entryModal');
}

async function fetchState() {
  try {
    const state = await api('/api/state');
    renderState(state);
  } catch (err) {
    console.error('Polling error:', err);
  }
}

async function handleToggleSlot(slotId) {
  try {
    const next = await api('/api/slot/toggle', 'POST', { slotId });
    renderState(next);
  } catch (err) {
    showToast(err.message);
  }
}

function openPayModal(slotId) {
  const slot = currentState?.slots.find((s) => s.id === slotId);
  if (!slot || !slot.irOccupied) return;
  activePaySlotId = slotId;

  const plate = slot.vehicle?.plate;
  const regVeh = (plate && currentState.vehicles) ? currentState.vehicles[plate] : null;
  const walletBal = regVeh ? regVeh.walletBalance : 0;
  const fee = slot.currentAmount;
  const walletUsed = Math.min(walletBal, fee);
  const extraDue = Math.max(0, fee - walletUsed);
  const walletAfter = Math.max(0, walletBal - walletUsed);

  el('billSummary').innerHTML = `
    <div class="bill-row"><span>Slot</span><strong>${slot.name}</strong></div>
    <div class="bill-row"><span>Vehicle Plate</span><strong>${plate || 'N/A'}</strong></div>
    <div class="bill-row"><span>Vehicle Type</span><span>${slot.vehicle?.vehicleType || 'Car / Private Taxi'}</span></div>
    <div class="bill-row"><span>Duration</span><strong>${formatDuration(slot.durationSec)}</strong></div>
    <div class="bill-row"><span>Parking Fee</span><strong>₹${fee}</strong></div>
    ${regVeh ? `
      <div class="bill-row"><span>Wallet Balance</span><strong class="text-amber">₹${walletBal}</strong></div>
      <div class="bill-row"><span>Deducted from Wallet</span><strong class="text-green">- ₹${walletUsed}</strong></div>
      <div class="bill-row"><span>Balance Credited Back to Wallet</span><strong class="text-blue">₹${walletAfter}</strong></div>
    ` : ''}
    <div class="bill-row bill-total"><span>Net Payable Now</span><span>₹${extraDue}</span></div>
  `;

  const hasLiveKey = Boolean(currentState.razorpayKeyId);
  el('rzpModeBadge').textContent = extraDue === 0 ? 'Wallet Settlement' : (hasLiveKey ? 'Razorpay Live/Test Key' : 'Demo Checkout');
  el('razorpaySimBox').classList.toggle('hidden', hasLiveKey || extraDue === 0);
  el('btnConfirmPay').textContent = extraDue === 0
    ? `Pay ₹${walletUsed} from Wallet & Raise Exit Servo`
    : `Pay ₹${extraDue} via Razorpay & Raise Exit Servo`;

  openModal('payModal');
}

async function completePayment(
  slotId,
  amount,
  paymentId,
  paymentMethod,
  razorpay_order_id = null,
  razorpay_signature = null
) {
  try {
    const res = await api('/api/exit/pay', 'POST', {
      slotId,
      amount,
      paymentId,
      paymentMethod,
      razorpay_order_id,
      razorpay_payment_id: paymentId,
      razorpay_signature,
    });
    closeModal('payModal');
    renderState(res.state);
    triggerCarExitAnimation();
    showToast(res.message);

    // Auto-close Exit Servo after 4 seconds (simulating car passing out)
    clearTimeout(exitAutoCloseTimer);
    exitAutoCloseTimer = setTimeout(async () => {
      const updated = await api('/api/servo', 'POST', { exitServo: 'CLOSED' });
      renderState(updated);
    }, 4000);
  } catch (err) {
    showToast(err.message);
  }
}

el('btnConfirmPay').addEventListener('click', async () => {
  const slot = currentState?.slots.find((s) => s.id === activePaySlotId);
  if (!slot) return;

  const keyId = currentState.razorpayKeyId;
  try {
    const orderInfo = await api('/api/razorpay/order', 'POST', { slotId: slot.id });
    if (orderInfo.coveredByWallet || orderInfo.extraRupees === 0) {
      completePayment(slot.id, orderInfo.amountRupees || slot.currentAmount, `wallet_${Date.now()}`, 'Wallet (Advance)');
      return;
    }

    if (keyId && typeof window.Razorpay === 'function') {
      const options = {
        key: orderInfo.keyId || keyId,
        amount: orderInfo.amount,
        currency: orderInfo.currency || 'INR',
        name: 'SmartPark IoT',
        description: `Balance Parking Fee for ${slot.vehicle?.plate || slot.name}`,
        handler: function (response) {
          completePayment(
            slot.id,
            orderInfo.amountRupees || slot.currentAmount,
            response.razorpay_payment_id,
            'Razorpay Gateway',
            response.razorpay_order_id,
            response.razorpay_signature
          );
        },
        prefill: {
          name: slot.vehicle?.owner || 'Guest',
          contact: slot.vehicle?.phone || '',
        },
        theme: { color: '#2563eb' },
      };
      if (orderInfo.orderId) {
        options.order_id = orderInfo.orderId;
      }
      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', (resp) => {
        showToast(resp.error?.description || 'Razorpay payment failed');
      });
      rzp.open();
      return;
    }
  } catch (err) {
    showToast(`Razorpay init error: ${err.message}`);
    return;
  }

  const method = el('rzpMethodSelect').value;
  const simId = `pay_rzp_${Math.random().toString(36).slice(2, 10)}`;
  completePayment(slot.id, slot.currentAmount, simId, method);
});

// Live check vehicle registration status in Entry Modal
async function refreshEntryRegStatus() {
  const plate = el('plateInput').value.trim().toUpperCase();
  const pill = el('entryRegStatus');
  const btn = el('btnEntrySubmit');
  if (!plate) {
    pill.classList.add('hidden');
    btn.textContent = 'Approve Entry & Open Servo';
    return;
  }
  try {
    const info = await api(`/api/vehicle/check?plate=${encodeURIComponent(plate)}`);
    pill.classList.remove('hidden');
    if (info.registered) {
      pill.textContent = `✅ Registered Vehicle (Wallet: ₹${info.walletBalance}) — No ₹100 advance needed`;
      btn.textContent = 'Approve Entry & Open Servo';
    } else {
      pill.textContent = '🆕 New Vehicle — ₹100 advance required (credited to wallet)';
      btn.textContent = 'Pay ₹100 Advance & Open Servo';
    }
  } catch {
    pill.classList.add('hidden');
  }
}
el('plateInput').addEventListener('blur', refreshEntryRegStatus);

// Entry Form Submit
el('entryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    plate: el('plateInput').value,
    owner: el('ownerInput').value,
    phone: el('phoneInput').value,
    vehicleType: el('typeInput').value,
    slotId: el('slotSelect').value ? Number(el('slotSelect').value) : null,
  };
  try {
    const res = await api('/api/entry', 'POST', payload);
    closeModal('entryModal');
    el('entryForm').reset();
    el('entryRegStatus').classList.add('hidden');
    renderState(res.state);
    triggerCarEntryAnimation();
    showToast(res.message);
  } catch (err) {
    if (err.status === 402 && err.data?.needsAdvance) {
      try {
        const payResp = await collectAdvanceViaRazorpay(payload.plate, payload.owner);
        const retry = await api('/api/entry', 'POST', {
          ...payload,
          advancePaid: true,
          advancePaymentId: payResp.razorpay_payment_id,
        });
        closeModal('entryModal');
        el('entryForm').reset();
        el('entryRegStatus').classList.add('hidden');
        renderState(retry.state);
        triggerCarEntryAnimation();
        showToast(retry.message);
      } catch (payErr) {
        showToast(payErr.message);
      }
      return;
    }
    closeModal('entryModal');
    if (err.status === 409) {
      openModal('fullModal');
    } else {
      showToast(err.message);
    }
  }
});

// Simulate Car at Inlet (<30 cm) button
el('btnSimUltrasonic').addEventListener('click', async () => {
  try {
    ultrasonicPopupShown = false;
    const next = await api('/api/iot/sensors', 'POST', { ultrasonicDistance: 18 });
    renderState(next);
  } catch (err) {
    showToast(err.message);
  }
});

// Ultrasonic slider
el('ultrasonicSlider').addEventListener('change', async (e) => {
  const dist = Number(e.target.value);
  if (dist >= 30) ultrasonicPopupShown = false;
  const next = await api('/api/iot/sensors', 'POST', { ultrasonicDistance: dist });
  renderState(next);
});

el('btnCloseEntryServo').addEventListener('click', async () => {
  const next = await api('/api/servo', 'POST', { entryServo: 'CLOSED' });
  renderState(next);
});

el('btnTariff').addEventListener('click', () => openModal('tariffModal'));

el('btnSoundToggle').addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  el('btnSoundToggle').textContent = soundEnabled ? '🔊 Sound: ON' : '🔇 Sound: OFF';
  if (soundEnabled) playBuzzer('SERVO_TOGGLE');
});

el('btnAdminNewEntry').addEventListener('click', () => triggerUltrasonicPopup());
el('btnGateNewEntry').addEventListener('click', () => triggerUltrasonicPopup());

// Settings modal
el('btnSettings').addEventListener('click', () => {
  if (!currentState) return;
  el('baseFeeInput').value = currentState.pricing.baseFee;
  el('rateInput').value = currentState.pricing.ratePerUnit;
  el('unitSelect').value = currentState.pricing.unit;
  el('rzpKeyInput').value = currentState.razorpayKeyId || '';
  openModal('settingsModal');
});

el('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const next = await api('/api/settings', 'POST', {
      pricing: {
        baseFee: Number(el('baseFeeInput').value),
        ratePerUnit: Number(el('rateInput').value),
        unit: el('unitSelect').value,
      },
      razorpayKeyId: el('rzpKeyInput').value,
    });
    closeModal('settingsModal');
    renderState(next);
    showToast('Settings saved!');
  } catch (err) {
    showToast(err.message);
  }
});

// Reset Lot
el('btnReset').addEventListener('click', async () => {
  const next = await api('/api/reset', 'POST');
  renderState(next);
  showToast('Parking lot reset!');
});

// Admin Gate Manual Open/Close Buttons
el('btnAdminEntryOpen').addEventListener('click', async () => {
  const next = await api('/api/servo', 'POST', { entryServo: 'OPEN' });
  renderState(next);
  showToast('Admin opened Entry Servo');
});
el('btnAdminEntryClose').addEventListener('click', async () => {
  const next = await api('/api/servo', 'POST', { entryServo: 'CLOSED' });
  renderState(next);
  showToast('Admin closed Entry Servo');
});
el('btnAdminExitOpen').addEventListener('click', async () => {
  const next = await api('/api/servo', 'POST', { exitServo: 'OPEN' });
  renderState(next);
  showToast('Admin opened Exit Servo');
});
el('btnAdminExitClose').addEventListener('click', async () => {
  const next = await api('/api/servo', 'POST', { exitServo: 'CLOSED' });
  renderState(next);
  showToast('Admin closed Exit Servo');
});

// Landing Page -> Open Login / Register Modal
function openLoginModal(tab) {
  el('tabDriverLogin').classList.toggle('active', tab === 'driver');
  el('tabRegisterVehicle').classList.toggle('active', tab === 'register');
  el('tabAdminLogin').classList.toggle('active', tab === 'admin');
  el('vehicleLoginForm').classList.toggle('hidden', tab !== 'driver');
  el('registerVehicleForm').classList.toggle('hidden', tab !== 'register');
  el('loginForm').classList.toggle('hidden', tab !== 'admin');
  openModal('loginOverlay');
}

el('btnOpenRegister').addEventListener('click', () => openLoginModal('register'));
el('btnHeroRegister').addEventListener('click', () => openLoginModal('register'));
el('btnOpenDriverLogin').addEventListener('click', () => openLoginModal('driver'));
el('btnHeroDriver').addEventListener('click', () => openLoginModal('driver'));
el('btnOpenAdminLogin').addEventListener('click', () => openLoginModal('admin'));
el('btnHeroAdmin').addEventListener('click', () => openLoginModal('admin'));

// Login Tabs & Handlers
el('tabDriverLogin').addEventListener('click', () => openLoginModal('driver'));
el('tabRegisterVehicle').addEventListener('click', () => openLoginModal('register'));
el('tabAdminLogin').addEventListener('click', () => openLoginModal('admin'));

el('registerVehicleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  el('regError').classList.add('hidden');
  const plate = el('regPlateInput').value.trim().toUpperCase();
  const owner = el('regOwnerInput').value.trim();
  const vehicleType = el('regTypeInput').value;
  try {
    const check = await api(`/api/vehicle/check?plate=${encodeURIComponent(plate)}`);
    if (check.registered) {
      showToast(`Already registered! Wallet: ₹${check.walletBalance}. Opening portal...`);
      await performVehicleLogin(plate, vehicleType);
      return;
    }
    const payResp = await collectAdvanceViaRazorpay(plate, owner);
    const regRes = await api('/api/vehicle/register', 'POST', {
      plate,
      owner,
      vehicleType,
      paymentId: payResp.razorpay_payment_id,
      razorpay_order_id: payResp.razorpay_order_id,
      razorpay_payment_id: payResp.razorpay_payment_id,
      razorpay_signature: payResp.razorpay_signature,
    });
    if (regRes.state) renderState(regRes.state);
    showToast(regRes.message);
    await performVehicleLogin(plate, vehicleType);
  } catch (err) {
    el('regError').textContent = err.message;
    el('regError').classList.remove('hidden');
  }
});

el('vehicleLoginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  el('vehicleLoginError').classList.add('hidden');
  try {
    await performVehicleLogin(el('loginPlateInput').value, el('loginVehicleType').value);
  } catch (err) {
    el('vehicleLoginError').textContent = err.message;
    el('vehicleLoginError').classList.remove('hidden');
  }
});

el('btnUserEnter').addEventListener('click', () => {
  if (!currentAuth || !currentState) return;
  triggerUltrasonicPopup(currentAuth.plate, currentAuth.vehicleType);
});

el('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await performAdminLogin(el('loginUsername').value, el('loginPassword').value);
  } catch (err) {
    el('loginError').textContent = err.message;
    el('loginError').classList.remove('hidden');
  }
});

el('btnLogout').addEventListener('click', () => {
  applyAuth(null);
  showToast('Logged out');
});

// Restore saved session if present
try {
  const savedAuth = JSON.parse(localStorage.getItem('smartpark_auth') || 'null');
  if (savedAuth && (savedAuth.role === 'admin' || (savedAuth.role === 'user' && savedAuth.plate))) {
    applyAuth(savedAuth);
  }
} catch {
  applyAuth(null);
}

// Initial load & polling
fetchState();
setInterval(fetchState, 1500);

// Smooth 1-second local timer tick between polls
setInterval(() => {
  if (!currentState) return;
  const now = Date.now();
  document.querySelectorAll('.slot-timer, #userTimer').forEach((node) => {
    const since = Number(node.dataset.since);
    if (since) {
      node.textContent = formatDuration(Math.max(1, Math.floor((now - since) / 1000)));
    }
  });
}, 1000);
