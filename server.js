const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'parking-data.json');

const DEFAULT_RZP_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_UBXBmLU6DtUqqu';
const DEFAULT_RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'XXUNET2BmD1hi7lyajMQYQo2';

const USERS = {
  admin: { password: process.env.ADMIN_PASSWORD || 'admin123', role: 'admin', name: 'Admin' },
  user: { password: process.env.USER_PASSWORD || 'user123', role: 'user', name: 'Driver / User' },
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function createInitialSlots() {
  const names = ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4'];
  return names.map((name, idx) => ({
    id: idx + 1,
    name,
    row: idx < 4 ? 'top' : 'bottom',
    irOccupied: false,
    occupiedSince: null,
    vehicle: null,
  }));
}

let state = {
  slots: createInitialSlots(),
  ultrasonicDistance: 120, // cm (>= 30 means no car at inlet)
  entryServo: 'CLOSED',    // 'OPEN' | 'CLOSED'
  exitServo: 'CLOSED',     // 'OPEN' | 'CLOSED'
  buzzer: {
    pattern: 'NONE',       // 'ULTRASONIC_ALERT' | 'ENTRY_OPEN' | 'SLOT_PARKED' | 'LOT_FULL' | 'EXIT_PAID' | 'SERVO_TOGGLE'
    seq: 0,
    timestamp: 0,
  },
  incomingCar: null,       // Car registered at entry gate, waiting to park in a slot
  vehicles: {},            // Registered vehicles & wallets: { [plate]: { plate, owner, phone, vehicleType, walletBalance, registeredAt } }
  records: [],             // Completed parking & payment records
  totalRevenue: 0,
  pricing: {
    baseFee: 20,           // INR base charge
    ratePerUnit: 10,       // INR per unit
    unit: 'minute',        // 'second' (demo) | 'minute' | 'hour'
  },
  razorpayKeyId: DEFAULT_RZP_KEY_ID,
  razorpayKeySecret: DEFAULT_RZP_KEY_SECRET,
  lastUpdated: Date.now(),
};

function loadPersistedData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (Array.isArray(raw.records)) state.records = raw.records;
      if (raw.vehicles && typeof raw.vehicles === 'object') state.vehicles = raw.vehicles;
      if (typeof raw.totalRevenue === 'number') state.totalRevenue = raw.totalRevenue;
      if (raw.pricing) state.pricing = { ...state.pricing, ...raw.pricing };
      if (typeof raw.razorpayKeyId === 'string' && raw.razorpayKeyId.trim()) {
        state.razorpayKeyId = raw.razorpayKeyId.trim();
      }
    }
  } catch (err) {
    console.error('Failed to load persisted data:', err.message);
  }
}

function savePersistedData() {
  try {
    const payload = {
      records: state.records.slice(0, 100),
      vehicles: state.vehicles,
      totalRevenue: state.totalRevenue,
      pricing: state.pricing,
      razorpayKeyId: state.razorpayKeyId,
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2));
  } catch (err) {
    console.error('Failed to save persisted data:', err.message);
  }
}

loadPersistedData();

const VEHICLE_TARIFFS = {
  'Bicycle': { h2: 5, h6: 10, h12: 15, h24: 30, monthly: '₹200 – ₹300' },
  'Two-Wheeler': { h2: 10, h6: 15, h12: 20, h24: 40, monthly: '₹360 – ₹600' },
  'Auto / E-Rickshaw': { h2: 10, h6: 15, h12: 20, h24: 40, monthly: '₹720 – ₹1,000' },
  'Car / Private Taxi': { h2: 20, h6: 30, h12: 40, h24: 80, h24Max: 180, monthly: '₹1,500 – ₹2,000' },
  'Commercial Van / Tempo': { h2: 50, h6: 75, h12: 100, h24: 200, monthly: '₹5,000' },
};

function calculateFee(occupiedSince, now = Date.now(), vehicleType = 'Car / Private Taxi') {
  if (!occupiedSince) return { durationSec: 0, amount: 0 };
  const durationSec = Math.max(1, Math.floor((now - occupiedSince) / 1000));
  const tariff = VEHICLE_TARIFFS[vehicleType] || VEHICLE_TARIFFS['Car / Private Taxi'];

  const hours = durationSec / 3600;
  let amount = tariff.h2;

  if (hours <= 2) {
    amount = tariff.h2;
  } else if (hours <= 6) {
    amount = tariff.h6;
  } else if (hours <= 12) {
    amount = tariff.h12;
  } else if (hours <= 24) {
    if (tariff.h24Max && hours > 18) {
      amount = tariff.h24Max;
    } else {
      amount = tariff.h24;
    }
  } else {
    const extraDays = Math.floor(hours / 24);
    const remHours = hours % 24;
    const dayRate = tariff.h24Max || tariff.h24;
    let remFee = tariff.h2;
    if (remHours > 12) remFee = dayRate;
    else if (remHours > 6) remFee = tariff.h12;
    else if (remHours > 2) remFee = tariff.h6;
    amount = extraDays * dayRate + remFee;
  }

  return { durationSec, amount: Math.round(amount) };
}

function triggerBuzzer(pattern) {
  state.buzzer = {
    pattern,
    seq: (state.buzzer?.seq || 0) + 1,
    timestamp: Date.now(),
  };
}

function getPublicState() {
  const now = Date.now();
  const occupiedCount = state.slots.filter((s) => s.irOccupied).length;
  const freeCount = state.slots.length - occupiedCount;
  const slotsWithBilling = state.slots.map((slot) => {
    if (slot.irOccupied && slot.occupiedSince) {
      const { durationSec, amount } = calculateFee(
        slot.occupiedSince,
        now,
        slot.vehicle?.vehicleType
      );
      return { ...slot, durationSec, currentAmount: amount };
    }
    return { ...slot, durationSec: 0, currentAmount: 0 };
  });

  const { razorpayKeySecret, ...safeState } = state;
  return {
    ...safeState,
    slots: slotsWithBilling,
    occupiedCount,
    freeCount,
    isFull: freeCount === 0,
    serverTime: now,
  };
}

function createRazorpayOrder(amountInRupees, receipt) {
  return new Promise((resolve, reject) => {
    const amountPaise = Math.max(100, Math.round(amountInRupees * 100));
    const payload = JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt: String(receipt).slice(0, 40),
    });
    const auth = Buffer.from(`${state.razorpayKeyId}:${state.razorpayKeySecret}`).toString('base64');
    const req = https.request(
      {
        hostname: 'api.razorpay.com',
        path: '/v1/orders',
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 8000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300 && parsed.id) {
              resolve(parsed);
            } else {
              reject(new Error(parsed.error?.description || 'Razorpay order creation failed'));
            }
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Razorpay API timeout'));
    });
    req.write(payload);
    req.end();
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  let reqPath = req.url.split('?')[0];
  if (reqPath === '/') reqPath = '/index.html';
  const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404);
        return res.end('Not Found');
      }
      res.writeHead(500);
      return res.end('Internal Server Error');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    return sendJson(res, 204, {});
  }

  const urlPath = req.url.split('?')[0];

  try {
    // 0. Login (Vehicle Number for User, or Admin credentials)
    if (req.method === 'POST' && urlPath === '/api/login') {
      const body = await parseBody(req);
      const plate = String(body.plate || '').trim().toUpperCase();
      if (plate && body.mode !== 'admin') {
        const isRegistered = Boolean(state.vehicles[plate]);
        const isParked = state.slots.some(
          (s) => s.irOccupied && s.vehicle && s.vehicle.plate === plate
        );
        const isIncoming = state.incomingCar && state.incomingCar.plate === plate;
        if (!isRegistered && !isParked && !isIncoming) {
          return sendJson(res, 401, {
            error: `Vehicle "${plate}" is not registered yet. Please register with ₹100 advance or enter at the inlet gate first.`,
            needsRegistration: true,
          });
        }
        return sendJson(res, 200, {
          success: true,
          role: 'user',
          plate,
          name: plate,
          registered: isRegistered,
          walletBalance: state.vehicles[plate]?.walletBalance ?? 0,
        });
      }

      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const account = USERS[username];
      if (!account || account.password !== password) {
        return sendJson(res, 401, { error: 'Invalid admin username or password.' });
      }
      return sendJson(res, 200, {
        success: true,
        username,
        role: account.role,
        name: account.name,
      });
    }

    // 0b. Check if vehicle is registered & wallet balance
    if (req.method === 'GET' && urlPath === '/api/vehicle/check') {
      const u = new URL(req.url, 'http://localhost');
      const plate = String(u.searchParams.get('plate') || '').trim().toUpperCase();
      const veh = plate ? state.vehicles[plate] : null;
      return sendJson(res, 200, {
        plate,
        registered: Boolean(veh),
        walletBalance: veh ? veh.walletBalance : 0,
        advanceRequired: veh ? 0 : 100,
        vehicle: veh || null,
      });
    }

    // 0c. Create Razorpay Order for ₹100 Registration Advance
    if (req.method === 'POST' && urlPath === '/api/razorpay/advance-order') {
      const body = await parseBody(req);
      const plate = String(body.plate || 'VEHICLE').trim().toUpperCase();
      const amountRupees = 100;
      try {
        const order = await createRazorpayOrder(amountRupees, `adv_${plate}_${Date.now()}`);
        return sendJson(res, 200, {
          keyId: state.razorpayKeyId,
          orderId: order.id,
          amount: order.amount,
          amountRupees,
          currency: order.currency,
        });
      } catch (err) {
        return sendJson(res, 200, {
          keyId: state.razorpayKeyId,
          orderId: null,
          amount: 10000,
          amountRupees,
          currency: 'INR',
          fallback: true,
        });
      }
    }

    // 0d. Register vehicle with ₹100 advance (skipped if already registered)
    if (req.method === 'POST' && urlPath === '/api/vehicle/register') {
      const body = await parseBody(req);
      const plate = String(body.plate || '').trim().toUpperCase();
      if (!plate) {
        return sendJson(res, 400, { error: 'Vehicle number plate is required.' });
      }
      if (state.vehicles[plate]) {
        return sendJson(res, 200, {
          alreadyRegistered: true,
          advanceCharged: 0,
          message: `Vehicle ${plate} is already registered! Wallet balance: ₹${state.vehicles[plate].walletBalance}.`,
          vehicle: state.vehicles[plate],
          state: getPublicState(),
        });
      }

      if (body.razorpay_order_id && body.razorpay_payment_id && body.razorpay_signature) {
        const expected = crypto
          .createHmac('sha256', state.razorpayKeySecret)
          .update(`${body.razorpay_order_id}|${body.razorpay_payment_id}`)
          .digest('hex');
        if (expected !== body.razorpay_signature) {
          return sendJson(res, 400, { error: 'Razorpay signature verification failed!' });
        }
      }

      const now = Date.now();
      const veh = {
        plate,
        owner: String(body.owner || '').trim() || 'Guest Driver',
        phone: String(body.phone || '').trim(),
        vehicleType: String(body.vehicleType || 'Car / Private Taxi').trim(),
        walletBalance: 100,
        advancePaid: 100,
        registeredAt: now,
        lastPaymentId: body.paymentId || `adv_rzp_${Math.random().toString(36).slice(2, 10)}`,
      };
      state.vehicles[plate] = veh;
      savePersistedData();

      return sendJson(res, 200, {
        alreadyRegistered: false,
        advanceCharged: 100,
        message: `Vehicle ${plate} registered! ₹100 advance credited to wallet.`,
        vehicle: veh,
        state: getPublicState(),
      });
    }

    // 1. Get full parking lot state
    if (req.method === 'GET' && urlPath === '/api/state') {
      return sendJson(res, 200, getPublicState());
    }

    // 2. IoT ESP32/Arduino command polling
    if (req.method === 'GET' && urlPath === '/api/iot/commands') {
      const occupiedCount = state.slots.filter((s) => s.irOccupied).length;
      return sendJson(res, 200, {
        entryServo: state.entryServo,
        exitServo: state.exitServo,
        freeSlots: 8 - occupiedCount,
        occupiedSlots: occupiedCount,
        isFull: occupiedCount >= 8,
        buzzer: state.buzzer,
      });
    }

    // 3. IoT ESP32/Arduino sensor update
    if (req.method === 'POST' && urlPath === '/api/iot/sensors') {
      const body = await parseBody(req);
      if (typeof body.ultrasonicDistance === 'number') {
        const prevDist = state.ultrasonicDistance;
        state.ultrasonicDistance = Math.max(0, Math.min(400, body.ultrasonicDistance));
        if (state.ultrasonicDistance < 30 && prevDist >= 30) {
          const occ = state.slots.filter((s) => s.irOccupied).length;
          triggerBuzzer(occ >= 8 ? 'LOT_FULL' : 'ULTRASONIC_ALERT');
        }
      }
      if (Array.isArray(body.irSensors) && body.irSensors.length === 8) {
        const now = Date.now();
        body.irSensors.forEach((occupied, idx) => {
          const slot = state.slots[idx];
          const nextState = Boolean(occupied);
          if (nextState && !slot.irOccupied) {
            slot.irOccupied = true;
            slot.occupiedSince = now;
            if (state.incomingCar) {
              slot.vehicle = { ...state.incomingCar, slotId: slot.id, slotName: slot.name };
              state.incomingCar = null;
              state.entryServo = 'CLOSED';
            } else if (!slot.vehicle) {
              slot.vehicle = {
                plate: `IOT-${slot.name}-${String(now).slice(-3)}`,
                owner: 'Sensor Auto-Detect',
                phone: '',
                vehicleType: 'Car',
                entryTime: now,
              };
            }
          } else if (!nextState && slot.irOccupied) {
            slot.irOccupied = false;
            slot.occupiedSince = null;
            slot.vehicle = null;
          }
        });
      }
      state.lastUpdated = Date.now();
      return sendJson(res, 200, getPublicState());
    }

    // 4. Vehicle entry registration at inlet
    if (req.method === 'POST' && urlPath === '/api/entry') {
      const body = await parseBody(req);
      const occupiedCount = state.slots.filter((s) => s.irOccupied).length;
      if (occupiedCount >= 8) {
        triggerBuzzer('LOT_FULL');
        return sendJson(res, 409, {
          error: 'Parking lot is FULL! All 8 slots are occupied. Entry denied.',
          isFull: true,
        });
      }

      const plate = String(body.plate || '').trim().toUpperCase();
      const owner = String(body.owner || '').trim();
      const phone = String(body.phone || '').trim();
      const vehicleType = String(body.vehicleType || 'Car / Private Taxi').trim();
      const autoParkSlotId = body.slotId ? Number(body.slotId) : null;

      if (!plate) {
        return sendJson(res, 400, { error: 'Vehicle plate number is required.' });
      }

      // Check registration & ₹100 advance rule
      let registeredVeh = state.vehicles[plate];
      if (!registeredVeh) {
        if (!body.advancePaid) {
          return sendJson(res, 402, {
            needsAdvance: true,
            advanceAmount: 100,
            error: `Vehicle ${plate} is not registered yet. Please pay ₹100 advance to register & enter.`,
          });
        }
        registeredVeh = {
          plate,
          owner: owner || 'Guest Driver',
          phone,
          vehicleType,
          walletBalance: 100,
          advancePaid: 100,
          registeredAt: Date.now(),
          lastPaymentId: body.advancePaymentId || `adv_rzp_${Math.random().toString(36).slice(2, 10)}`,
        };
        state.vehicles[plate] = registeredVeh;
        savePersistedData();
      }

      const now = Date.now();
      const car = {
        plate,
        owner: owner || registeredVeh.owner || 'Guest Driver',
        phone: phone || registeredVeh.phone || '',
        vehicleType: vehicleType || registeredVeh.vehicleType || 'Car / Private Taxi',
        entryTime: now,
      };

      // Open entry servo after valid entry
      state.entryServo = 'OPEN';
      state.ultrasonicDistance = 120; // Reset ultrasonic after gate opens
      triggerBuzzer('ENTRY_OPEN');

      if (autoParkSlotId) {
        const target = state.slots.find((s) => s.id === autoParkSlotId && !s.irOccupied);
        if (target) {
          target.irOccupied = true;
          target.occupiedSince = now;
          target.vehicle = { ...car, slotId: target.id, slotName: target.name };
          state.incomingCar = null;
          state.lastUpdated = now;
          return sendJson(res, 200, {
            message: `Entry approved! Gate opened and ${plate} parked in ${target.name}.`,
            state: getPublicState(),
          });
        }
      }

      // Otherwise hold as incomingCar until an IR sensor triggers (or user clicks an empty slot)
      state.incomingCar = car;
      state.lastUpdated = now;
      return sendJson(res, 200, {
        message: `Entry approved for ${plate}! Entry servo is OPEN. Drive into any green slot.`,
        state: getPublicState(),
      });
    }

    // 5. Toggle a slot's IR sensor (simulate car entering/leaving slot)
    if (req.method === 'POST' && urlPath === '/api/slot/toggle') {
      const body = await parseBody(req);
      const slotId = Number(body.slotId);
      const slot = state.slots.find((s) => s.id === slotId);
      if (!slot) {
        return sendJson(res, 404, { error: 'Slot not found' });
      }

      const now = Date.now();
      if (!slot.irOccupied) {
        slot.irOccupied = true;
        slot.occupiedSince = now;
        triggerBuzzer('SLOT_PARKED');
        if (state.incomingCar) {
          slot.vehicle = { ...state.incomingCar, slotId: slot.id, slotName: slot.name };
          state.incomingCar = null;
          state.entryServo = 'CLOSED';
        } else {
          slot.vehicle = {
            plate: `KA-01-${Math.floor(1000 + Math.random() * 9000)}`,
            owner: 'Direct Sensor Entry',
            phone: '',
            vehicleType: 'Car',
            entryTime: now,
          };
        }
      } else {
        slot.irOccupied = false;
        slot.occupiedSince = null;
        slot.vehicle = null;
      }

      state.lastUpdated = now;
      return sendJson(res, 200, getPublicState());
    }

    // 5b. Create Razorpay Order for Exit Gate (accounts for Wallet Balance)
    if (req.method === 'POST' && urlPath === '/api/razorpay/order') {
      const body = await parseBody(req);
      const slotId = Number(body.slotId);
      const slot = state.slots.find((s) => s.id === slotId && s.irOccupied);
      if (!slot) {
        return sendJson(res, 400, { error: 'Slot is not currently occupied.' });
      }
      const { amount } = calculateFee(slot.occupiedSince, Date.now(), slot.vehicle?.vehicleType);
      const plate = slot.vehicle?.plate;
      const walletBalance = (plate && state.vehicles[plate]) ? state.vehicles[plate].walletBalance : 0;
      const walletUsed = Math.min(walletBalance, amount);
      const extraRupees = Math.max(0, amount - walletUsed);

      if (extraRupees === 0) {
        return sendJson(res, 200, {
          coveredByWallet: true,
          walletBalance,
          walletUsed,
          walletBalanceAfter: walletBalance - walletUsed,
          amountRupees: amount,
          extraRupees: 0,
        });
      }

      try {
        const order = await createRazorpayOrder(extraRupees, `slot_${slot.name}_${Date.now()}`);
        return sendJson(res, 200, {
          coveredByWallet: false,
          walletBalance,
          walletUsed,
          keyId: state.razorpayKeyId,
          orderId: order.id,
          amount: order.amount,
          amountRupees: amount,
          extraRupees,
          currency: order.currency,
        });
      } catch (err) {
        console.warn('Razorpay Order API fallback:', err.message);
        return sendJson(res, 200, {
          coveredByWallet: false,
          walletBalance,
          walletUsed,
          keyId: state.razorpayKeyId,
          orderId: null,
          amount: Math.max(100, Math.round(extraRupees * 100)),
          amountRupees: amount,
          extraRupees,
          currency: 'INR',
          fallback: true,
          warning: err.message,
        });
      }
    }

    // 6. Pay at Exit Gate (deducts from Wallet first, Razorpay for any excess) & open Exit Servo
    if (req.method === 'POST' && urlPath === '/api/exit/pay') {
      const body = await parseBody(req);
      const slotId = Number(body.slotId);
      const slot = state.slots.find((s) => s.id === slotId);
      if (!slot || !slot.irOccupied) {
        return sendJson(res, 400, { error: 'Selected slot is not currently occupied.' });
      }

      // Verify Razorpay signature when orderId & signature are provided
      if (body.razorpay_order_id && body.razorpay_payment_id && body.razorpay_signature) {
        const expected = crypto
          .createHmac('sha256', state.razorpayKeySecret)
          .update(`${body.razorpay_order_id}|${body.razorpay_payment_id}`)
          .digest('hex');
        if (expected !== body.razorpay_signature) {
          return sendJson(res, 400, { error: 'Razorpay payment signature verification failed!' });
        }
      }

      const now = Date.now();
      const { durationSec, amount } = calculateFee(
        slot.occupiedSince,
        now,
        slot.vehicle?.vehicleType
      );
      const finalAmount = typeof body.amount === 'number' && body.amount > 0 ? body.amount : amount;

      const plate = slot.vehicle?.plate || `SLOT-${slot.name}`;
      const veh = state.vehicles[plate];
      let walletUsed = 0;
      let walletBalanceAfter = 0;
      let extraPaid = finalAmount;

      if (veh) {
        walletUsed = Math.min(veh.walletBalance, finalAmount);
        veh.walletBalance = Math.max(0, veh.walletBalance - walletUsed);
        walletBalanceAfter = veh.walletBalance;
        extraPaid = Math.max(0, finalAmount - walletUsed);
      }

      const record = {
        id: `TXN-${now}`,
        plate,
        owner: slot.vehicle?.owner || 'Guest',
        vehicleType: slot.vehicle?.vehicleType || 'Car / Private Taxi',
        slotId: slot.id,
        slotName: slot.name,
        entryTime: slot.occupiedSince,
        exitTime: now,
        durationSec,
        amount: finalAmount,
        walletUsed,
        extraPaid,
        walletBalanceAfter,
        paymentId:
          extraPaid === 0
            ? `wallet_${String(now).slice(-6)}`
            : body.paymentId || `pay_rzp_${Math.random().toString(36).slice(2, 10)}`,
        paymentMethod: extraPaid === 0 ? 'Wallet (Advance)' : body.paymentMethod || 'Razorpay',
        status: 'PAID',
      };

      state.records.unshift(record);
      state.totalRevenue += finalAmount;
      state.exitServo = 'OPEN';
      triggerBuzzer('EXIT_PAID');

      // Clear slot as car exits
      slot.irOccupied = false;
      slot.occupiedSince = null;
      slot.vehicle = null;
      state.lastUpdated = now;
      savePersistedData();

      const walletMsg = veh
        ? ` Deducted ₹${walletUsed} from wallet. Remaining wallet balance: ₹${walletBalanceAfter}.`
        : '';

      return sendJson(res, 200, {
        message: `Exit cleared (Total ₹${finalAmount}).${walletMsg} Exit servo is OPEN.`,
        record,
        walletBalance: walletBalanceAfter,
        state: getPublicState(),
      });
    }

    // 7. Control servos (close after car passes)
    if (req.method === 'POST' && urlPath === '/api/servo') {
      const body = await parseBody(req);
      if (body.entryServo === 'OPEN' || body.entryServo === 'CLOSED') {
        state.entryServo = body.entryServo;
        triggerBuzzer('SERVO_TOGGLE');
      }
      if (body.exitServo === 'OPEN' || body.exitServo === 'CLOSED') {
        state.exitServo = body.exitServo;
        triggerBuzzer('SERVO_TOGGLE');
      }
      state.lastUpdated = Date.now();
      return sendJson(res, 200, getPublicState());
    }

    // 8. Update pricing / Razorpay settings
    if (req.method === 'POST' && urlPath === '/api/settings') {
      const body = await parseBody(req);
      if (body.pricing) {
        state.pricing = {
          baseFee: Math.max(0, Number(body.pricing.baseFee ?? state.pricing.baseFee)),
          ratePerUnit: Math.max(1, Number(body.pricing.ratePerUnit ?? state.pricing.ratePerUnit)),
          unit: ['second', 'minute', 'hour'].includes(body.pricing.unit)
            ? body.pricing.unit
            : state.pricing.unit,
        };
      }
      if (typeof body.razorpayKeyId === 'string') {
        state.razorpayKeyId = body.razorpayKeyId.trim();
      }
      savePersistedData();
      return sendJson(res, 200, getPublicState());
    }

    // 9. Reset parking lot state
    if (req.method === 'POST' && urlPath === '/api/reset') {
      state.slots = createInitialSlots();
      state.ultrasonicDistance = 120;
      state.entryServo = 'CLOSED';
      state.exitServo = 'CLOSED';
      state.incomingCar = null;
      state.lastUpdated = Date.now();
      return sendJson(res, 200, getPublicState());
    }

    // Serve static frontend files
    if (req.method === 'GET') {
      return serveStatic(req, res);
    }

    return sendJson(res, 404, { error: 'Endpoint not found' });
  } catch (err) {
    console.error('Server error:', err);
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, () => {
  console.log(`Smart Car Parking IoT server running at http://localhost:${PORT}`);
});
