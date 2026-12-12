// src/worker.js
// Worker duy nhất xử lý: phục vụ giao diện tĩnh (public/index.html) VÀ toàn bộ API /api/...
// Đây là mô hình "Workers + Static Assets" mới của Cloudflare (thay thế Pages Functions).

const TABLES = {
  clients: { pk: "client_id", columns: ["client_code","company_name","contact_person","email","phone","address","accountant_email","service_type","client_status","payment_terms_days","client_pays_fee_default","default_fee_mode"] },
  staff: { pk: "staff_id", columns: ["staff_code","full_name","nickname","role","bank_info","avg_hourly_rate_cents","management_fee_rate","management_fee_rate_pct","start_date","end_date","user_role","is_active"] },
  quotations: { pk: "quotation_id", columns: ["quotation_code","client_id","project_name","created_date","valid_until","contract_type","fee_payer","fee_mode","total_amount_cents","unit_price_cents","quantity","notes","status","is_direct"] },
  orders: { pk: "order_id", columns: ["order_code","quotation_id","client_id","project_name","contract_type","fee_payer","fee_mode","start_date","deadline","estimated_hours","rate_estimated","total_amount_cents","notes","status","staff_eta_date","client_promised_date"] },
  order_staff_payout: { pk: "id", columns: ["order_id","staff_id","fixed_amount_cents","delivered_date","completed"] },
  tasks: { pk: "task_id", columns: ["order_id","task_name","staff_id","hours","work_start","work_end","staff_eta_date","client_promised_date","client_rate_cents","staff_rate_cents","status","billing_cycle_id"] },
  billing_cycles: { pk: "cycle_id", columns: ["order_id","period_start","period_end","total_client_amount_cents","total_staff_amount_cents","transfer_fee_cents","invoice_id"] },
  invoices: { pk: "invoice_id", columns: ["invoice_code","order_id","client_id","base_amount_cents","transfer_fee_cents","total_amount_cents","rate_actual","status","sent_date","due_date","reminder_sent","paid_date"] },
  payouts: { pk: "payout_id", columns: ["staff_id","order_id","invoice_id","case_type","gross_amount_cents","management_fee_cents","tax_withheld_cents","net_amount_cents","net_amount_vnd","rate_payout","payout_date","status"] }
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

// D1 không chấp nhận giá trị undefined -> đổi thành null trước khi ghi
function nz(v) { return v === undefined ? null : v; }

// Mã nội bộ (không hiển thị trên giao diện) — tự sinh khi tạo mới nếu chưa có
const CODE_FIELDS = {
  clients: ["client_code", "CL"],
  staff: ["staff_code", "STF"],
  quotations: ["quotation_code", "Q"],
  orders: ["order_code", "JOB"],
};
function genCode(prefix) {
  return prefix + "-" + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1000);
}

// ------------------------------------------------------------
// TỰ ĐỘNG BỔ SUNG CỘT CÒN THIẾU (an toàn, KHÔNG xóa dữ liệu)
// Database tạo từ schema cũ sẽ thiếu các cột mới -> lỗi "has no column named ...".
// Đoạn này chạy 1 lần mỗi khi Worker khởi động: kiểm tra từng bảng, cột nào thiếu thì thêm vào.
// ------------------------------------------------------------
const MIGRATIONS = {
  clients: {
    address: "TEXT", accountant_email: "TEXT", service_type: "TEXT DEFAULT 'full'",
    client_status: "TEXT DEFAULT 'active'", payment_terms_days: "INTEGER DEFAULT 30",
    default_fee_mode: "TEXT DEFAULT 'client'",
  },
  staff: { management_fee_rate_pct: "REAL", start_date: "TEXT", end_date: "TEXT", nickname: "TEXT" },
  quotations: { fee_mode: "TEXT", notes: "TEXT", is_direct: "INTEGER NOT NULL DEFAULT 0", unit_price_cents: "INTEGER", quantity: "REAL" },
  orders: { project_name: "TEXT", fee_mode: "TEXT", total_amount_cents: "INTEGER NOT NULL DEFAULT 0", notes: "TEXT",
    staff_eta_date: "TEXT", client_promised_date: "TEXT" },
  tasks: { work_start: "TEXT", work_end: "TEXT", staff_eta_date: "TEXT", client_promised_date: "TEXT" },
};
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const [table, cols] of Object.entries(MIGRATIONS)) {
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const existing = new Set(results.map((r) => r.name));
        for (const [col, type] of Object.entries(cols)) {
          if (!existing.has(col)) await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
        }
      }
      // Đơn hàng cũ chưa có tên dự án -> lấy từ báo giá gốc
      await env.DB.prepare(
        `UPDATE orders SET project_name = (SELECT q.project_name FROM quotations q WHERE q.quotation_id = orders.quotation_id)
         WHERE project_name IS NULL OR project_name = ''`
      ).run();
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// Đọc chế độ phí chuyển đổi: ưu tiên cột mới fee_mode ('client'|'ecofree'|'none'),
// tự rơi về cột cũ fee_payer nếu bản ghi tạo trước khi có tính năng "Không có phí".
function feeMode(order) {
  return order.fee_mode || order.fee_payer || "client";
}

// Đọc % phí quản lý: ưu tiên cột mới management_fee_rate_pct (tự nhập, không giới hạn),
// tự rơi về cột cũ management_fee_rate (chỉ 20/30) nếu nhân viên tạo trước khi có tính năng này.
function staffFeeRate(staff) {
  return staff.management_fee_rate_pct ?? staff.management_fee_rate ?? 20;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        await ensureSchema(env);
        return await handleApi(request, env, url);
      } catch (e) {
        return json({ error: "Lỗi máy chủ: " + e.message }, 500);
      }
    }
    // Không phải /api -> trả về file tĩnh (index.html, css, js...) từ thư mục public
    return env.ASSETS.fetch(request);
  }
};

async function handleApi(request, env, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "clients"] hoặc ["api","approve-quotation"]
  const resource = parts[1];

  if (resource === "approve-quotation" && request.method === "POST") return approveQuotation(request, env);
  if (resource === "create-job" && request.method === "POST") return createJobDirect(request, env);
  if (resource === "calc-payout" && request.method === "POST") return calcPayout(request, env);
  if (resource === "report" && request.method === "GET") return getReport(request, env, url);
  if (resource === "finance-report" && request.method === "GET") return getFinanceReport(request, env, url);
  if (resource === "close-billing-cycle" && request.method === "POST") return closeBillingCycle(request, env);
  if (resource === "check-fixed-order-invoice" && request.method === "POST") return checkFixedOrderInvoice(request, env);
  if (resource === "invoice-detail" && request.method === "GET") return getInvoiceDetail(request, env, url);
  if (resource === "backup-all" && request.method === "GET") return backupAll(env);

  const cfg = TABLES[resource];
  if (!cfg) return json({ error: "Bảng không hợp lệ: " + resource }, 400);

  if (request.method === "GET") return listOrGet(request, env, resource, cfg, url);
  if (request.method === "POST") return createRecord(request, env, resource, cfg);
  if (request.method === "PUT") return updateRecord(request, env, resource, cfg, url);
  if (request.method === "DELETE") return deleteRecord(request, env, resource, cfg, url);
  return json({ error: "Phương thức không hỗ trợ" }, 405);
}

async function listOrGet(request, env, table, cfg, url) {
  const id = url.searchParams.get("id");
  if (id) {
    const row = await env.DB.prepare(`SELECT * FROM ${table} WHERE ${cfg.pk} = ?`).bind(id).first();
    return json(row || null);
  }
  const { results } = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY ${cfg.pk} DESC`).all();
  return json(results);
}

async function createRecord(request, env, table, cfg) {
  const body = await request.json();
  if (CODE_FIELDS[table] && !body[CODE_FIELDS[table][0]]) body[CODE_FIELDS[table][0]] = genCode(CODE_FIELDS[table][1]);
  // Cột cũ management_fee_rate (bắt buộc, chỉ nhận 20/30) — tự điền theo % mới để không lỗi NOT NULL
  if (table === "staff" && body.management_fee_rate === undefined) {
    body.management_fee_rate = parseFloat(body.management_fee_rate_pct) >= 25 ? 30 : 20;
  }
  const cols = cfg.columns.filter((c) => body[c] !== undefined);
  if (cols.length === 0) return json({ error: "Không có dữ liệu hợp lệ để tạo" }, 400);
  const placeholders = cols.map(() => "?").join(",");
  const res = await env.DB.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${placeholders})`)
    .bind(...cols.map((c) => body[c])).run();
  if (table === "tasks" && body.order_id) await syncOrderInvoices(env, body.order_id);
  return json({ id: res.meta.last_row_id, success: true });
}

async function updateRecord(request, env, table, cfg, url) {
  const id = url.searchParams.get("id");
  if (!id) return json({ error: "Thiếu id để cập nhật" }, 400);
  const body = await request.json();
  // Báo giá: chỉ được chuyển sang "Đã duyệt" qua /api/approve-quotation (để tự tạo Đơn hàng);
  // báo giá đã duyệt thì khóa trạng thái (Đơn hàng đã dựa vào nó).
  if (table === "quotations" && body.status !== undefined) {
    const cur = await env.DB.prepare("SELECT status FROM quotations WHERE quotation_id = ?").bind(id).first();
    if (cur && cur.status === "approved" && body.status !== "approved") {
      return json({ error: "This quote has already been approved into a Job — its status can no longer be changed." }, 400);
    }
    if (body.status === "approved" && (!cur || cur.status !== "approved")) {
      return json({ error: "To approve a quote, choose Approved in the Status list (this also creates the Job)." }, 400);
    }
  }
  const before = await env.DB.prepare(`SELECT * FROM ${table} WHERE ${cfg.pk} = ?`).bind(id).first();
  if (!before) return json({ error: "Không tìm thấy bản ghi" }, 404);
  if (table === "quotations" && before.status === "approved" && body.contract_type !== undefined && body.contract_type !== before.contract_type) {
    return json({ error: "This quote has already been approved into a Job — the Contract Type can no longer be changed." }, 400);
  }
  if (table === "invoices" && before.status !== "paid") await invoiceEditToOrder(env, before, body);

  const cols = cfg.columns.filter((c) => body[c] !== undefined);
  if (cols.length > 0) {
    const setClause = cols.map((c) => `${c} = ?`).join(", ");
    await env.DB.prepare(`UPDATE ${table} SET ${setClause} WHERE ${cfg.pk} = ?`)
      .bind(...cols.map((c) => body[c]), id).run();
  } else if (Object.keys(body).length === 0) {
    return json({ error: "Không có dữ liệu hợp lệ để cập nhật" }, 400);
  }

  // ---- Liên kết qua lại Báo giá ⇄ Đơn hàng ⇄ Hóa đơn (chỉ hóa đơn CHƯA thanh toán) ----
  let sync = null;
  if (table === "quotations") sync = await quoteToOrder(env, before, body);
  if (table === "orders") sync = await orderToQuote(env, before, body);
  if (table === "tasks") await syncOrderInvoices(env, before.order_id);
  if (table === "invoices" && before.order_id) await syncOrderInvoices(env, before.order_id);
  return json({ success: true, sync });
}

// ================= LIÊN KẾT BÁO GIÁ ⇄ ĐƠN HÀNG ⇄ HÓA ĐƠN =================
// Nguyên tắc (giống sổ sách nháp): hóa đơn CHƯA thanh toán luôn tính lại theo Đơn hàng;
// hóa đơn ĐÃ thanh toán thì đóng băng, không bị thay đổi nữa.
async function paidInvoiceCount(env, orderId) {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM invoices WHERE order_id = ? AND status = 'paid'").bind(orderId).first()).n;
}
// Tính lại số tiền mọi hóa đơn chưa thanh toán của 1 đơn hàng
async function syncOrderInvoices(env, orderId) {
  const order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(orderId).first();
  if (!order) return 0;
  const { results: invs } = await env.DB.prepare("SELECT * FROM invoices WHERE order_id = ? AND status != 'paid'").bind(orderId).all();
  const clientPaysFee = feeMode(order) === "client";
  for (const inv of invs) {
    let base = inv.base_amount_cents;
    if (order.contract_type === "fixed") {
      base = order.total_amount_cents || 0;
    } else {
      const cycle = await env.DB.prepare("SELECT cycle_id FROM billing_cycles WHERE invoice_id = ?").bind(inv.invoice_id).first();
      if (cycle) {
        const { results: ts } = await env.DB.prepare("SELECT hours, client_rate_cents, staff_rate_cents FROM tasks WHERE billing_cycle_id = ?").bind(cycle.cycle_id).all();
        base = ts.reduce((s, t) => s + Math.round((t.hours || 0) * (t.client_rate_cents || 0)), 0);
        const staffTotal = ts.reduce((s, t) => s + Math.round((t.hours || 0) * (t.staff_rate_cents || 0)), 0);
        await env.DB.prepare("UPDATE billing_cycles SET total_client_amount_cents = ?, total_staff_amount_cents = ?, transfer_fee_cents = ? WHERE cycle_id = ?")
          .bind(base, staffTotal, clientPaysFee ? Math.round(base * 0.05) : 0, cycle.cycle_id).run();
      }
    }
    const fee = clientPaysFee ? Math.round(base * 0.05) : 0;
    await env.DB.prepare("UPDATE invoices SET base_amount_cents = ?, transfer_fee_cents = ?, total_amount_cents = ? WHERE invoice_id = ?")
      .bind(base, fee, base + fee, inv.invoice_id).run();
  }
  return invs.length;
}
// Đổi đơn giá thu khách: cập nhật các task đang dùng đơn giá cũ (trừ task đã nằm trong hóa đơn đã thanh toán)
async function updateTaskRates(env, orderId, oldRate, newRate) {
  if (!oldRate || !newRate || oldRate === newRate) return;
  await env.DB.prepare(
    `UPDATE tasks SET client_rate_cents = ? WHERE order_id = ? AND client_rate_cents = ?
       AND (billing_cycle_id IS NULL OR billing_cycle_id NOT IN
         (SELECT bc.cycle_id FROM billing_cycles bc JOIN invoices i ON i.invoice_id = bc.invoice_id WHERE i.status = 'paid'))`
  ).bind(newRate, orderId, oldRate).run();
}
// Sửa Báo giá đã duyệt -> cập nhật Đơn hàng + hóa đơn chưa thanh toán (nếu đơn chưa có hóa đơn nào đã thanh toán)
async function quoteToOrder(env, before, body) {
  if (before.status !== "approved") return null;
  const order = await env.DB.prepare("SELECT * FROM orders WHERE quotation_id = ?").bind(before.quotation_id).first();
  if (!order) return null;
  if (await paidInvoiceCount(env, order.order_id) > 0) return { job_updated: false, reason: "paid_invoice" };
  const q = await env.DB.prepare("SELECT * FROM quotations WHERE quotation_id = ?").bind(before.quotation_id).first();
  await env.DB.prepare(
    `UPDATE orders SET project_name = ?, fee_mode = ?, total_amount_cents = ?, notes = ?,
       estimated_hours = CASE WHEN contract_type = 'hourly' THEN ? ELSE estimated_hours END WHERE order_id = ?`
  ).bind(nz(q.project_name), nz(q.fee_mode), q.total_amount_cents ?? 0, nz(q.notes), nz(q.quantity), order.order_id).run();
  await updateTaskRates(env, order.order_id, before.unit_price_cents, q.unit_price_cents);
  const n = await syncOrderInvoices(env, order.order_id);
  return { job_updated: true, invoices_updated: n };
}
// Sửa Đơn hàng -> cập nhật Báo giá gốc (giữ 2 bên khớp nhau) + hóa đơn chưa thanh toán
async function orderToQuote(env, before, body) {
  const q = await env.DB.prepare("SELECT * FROM quotations WHERE quotation_id = ?").bind(before.quotation_id).first();
  if (q) {
    const map = { project_name: "project_name", fee_mode: "fee_mode", total_amount_cents: "total_amount_cents", notes: "notes",
                  unit_price_cents: "unit_price_cents", quantity: "quantity" };
    const sets = Object.keys(map).filter((k) => body[k] !== undefined);
    if (sets.length) {
      await env.DB.prepare(`UPDATE quotations SET ${sets.map((k) => map[k] + " = ?").join(", ")} WHERE quotation_id = ?`)
        .bind(...sets.map((k) => body[k]), q.quotation_id).run();
    }
    if (before.contract_type === "hourly" && body.quantity !== undefined) {
      await env.DB.prepare("UPDATE orders SET estimated_hours = ? WHERE order_id = ?").bind(nz(body.quantity), before.order_id).run();
    }
    if (body.unit_price_cents !== undefined) await updateTaskRates(env, before.order_id, q.unit_price_cents, body.unit_price_cents);
  }
  const n = await syncOrderInvoices(env, before.order_id);
  return { invoices_updated: n };
}
// Sửa Tạm tính trên hóa đơn CHƯA thanh toán của đơn Trọn gói -> thành Giá trị của Đơn hàng (và Báo giá).
// Đơn Theo giờ: số tiền luôn tính từ task, nên bỏ qua số nhập tay. Phí 5% luôn tự tính theo Đơn hàng.
async function invoiceEditToOrder(env, inv, body) {
  const order = inv.order_id ? await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(inv.order_id).first() : null;
  if (order && order.contract_type === "fixed" && body.base_amount_cents !== undefined && body.base_amount_cents !== order.total_amount_cents) {
    await env.DB.prepare("UPDATE orders SET total_amount_cents = ? WHERE order_id = ?").bind(body.base_amount_cents, order.order_id).run();
    await env.DB.prepare("UPDATE quotations SET total_amount_cents = ?, unit_price_cents = ?, quantity = 1 WHERE quotation_id = ?")
      .bind(body.base_amount_cents, body.base_amount_cents, order.quotation_id).run();
  }
  if (order) { delete body.base_amount_cents; delete body.transfer_fee_cents; delete body.total_amount_cents; }
}

// Kiểm tra trước khi xóa: chỉ cho xóa khi bản ghi KHÔNG còn liên kết với dữ liệu khác
// (tránh mất lịch sử báo giá / đơn hàng / hóa đơn / thù lao). Thông báo viết tiếng Anh để lớp dịch EN/VI tự dịch.
async function deleteBlockReason(env, table, id) {
  const count = async (sql) => (await env.DB.prepare(sql).bind(id).first()).n;
  if (table === "clients") {
    const q = await count("SELECT COUNT(*) AS n FROM quotations WHERE client_id = ? AND COALESCE(is_direct,0) = 0");
    const o = await count("SELECT COUNT(*) AS n FROM orders WHERE client_id = ?");
    const i = await count("SELECT COUNT(*) AS n FROM invoices WHERE client_id = ?");
    if (q + o + i > 0) {
      return `Cannot delete: this client still has ${q} quote(s), ${o} job(s), ${i} invoice(s). ` +
             `Delete the unused quotes first, or set Client Status to Inactive to keep the history.`;
    }
  }
  if (table === "quotations") {
    const o = await count("SELECT COUNT(*) AS n FROM orders WHERE quotation_id = ?");
    if (o > 0) return "Cannot delete: this quote has already been approved into a Job.";
  }
  return null;
}

async function deleteRecord(request, env, table, cfg, url) {
  const id = url.searchParams.get("id");
  if (!id) return json({ error: "Thiếu id để xóa" }, 400);
  const reason = await deleteBlockReason(env, table, id);
  if (reason) return json({ error: reason }, 400);
  try {
    await env.DB.prepare(`DELETE FROM ${table} WHERE ${cfg.pk} = ?`).bind(id).run();
  } catch (e) {
    // Lớp bảo vệ cuối của database: còn dữ liệu liên kết -> không cho xóa
    if (String(e.message).includes("FOREIGN KEY")) {
      return json({ error: "Cannot delete: this record is still linked to other data." }, 400);
    }
    throw e;
  }
  return json({ success: true });
}

async function approveQuotation(request, env) {
  const { quotation_id, start_date } = await request.json();
  if (!quotation_id) return json({ error: "Thiếu quotation_id" }, 400);
  const q = await env.DB.prepare("SELECT * FROM quotations WHERE quotation_id = ?").bind(quotation_id).first();
  if (!q) return json({ error: "Không tìm thấy báo giá" }, 404);
  if (q.status === "approved") return json({ error: "Báo giá này đã được duyệt trước đó" }, 400);
  const order_code = genCode("JOB"); // mã nội bộ, không hiển thị
  const res = await env.DB.prepare(
    `INSERT INTO orders (order_code, quotation_id, client_id, project_name, contract_type, fee_payer, fee_mode, start_date, estimated_hours, rate_estimated, total_amount_cents, notes, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, date('now')), ?, 1, ?, ?, 'in_progress')`
  ).bind(order_code, q.quotation_id, q.client_id, nz(q.project_name), q.contract_type, nz(q.fee_payer), nz(q.fee_mode),
         nz(start_date), q.contract_type === "hourly" ? nz(q.quantity) : null, // số giờ báo giá -> Số giờ dự kiến của Đơn hàng
         q.total_amount_cents ?? 0, nz(q.notes)).run();
  await env.DB.prepare("UPDATE quotations SET status = 'approved' WHERE quotation_id = ?").bind(quotation_id).run();
  return json({ success: true, order_id: res.meta.last_row_id, project_name: q.project_name });
}

// Tạo Đơn hàng trực tiếp (không qua Báo giá).
// Database yêu cầu mỗi Đơn hàng phải gắn 1 Báo giá gốc -> hệ thống tự tạo 1 "báo giá ẩn"
// (is_direct = 1, trạng thái Đã duyệt) để giữ nguyên toàn bộ liên kết & logic cũ. Báo giá ẩn không hiện ở tab Quotes.
async function createJobDirect(request, env) {
  const b = await request.json();
  if (!b.client_id || !b.project_name || !["fixed", "hourly"].includes(b.contract_type)) {
    return json({ error: "Thiếu Khách hàng, Tên dự án hoặc Hình thức hợp đồng" }, 400);
  }
  const client = await env.DB.prepare("SELECT * FROM clients WHERE client_id = ?").bind(b.client_id).first();
  if (!client) return json({ error: "Không tìm thấy khách hàng" }, 404);
  const feeModeVal = b.fee_mode || client.default_fee_mode || (client.client_pays_fee_default ? "client" : "ecofree");
  const total = parseInt(b.total_amount_cents) || 0;
  const qty = b.quantity === undefined || b.quantity === "" ? null : Number(b.quantity);
  // Số giờ báo giá (Theo giờ) -> Số giờ dự kiến của Đơn hàng, giống luồng duyệt Báo giá
  const estHours = b.estimated_hours ?? (b.contract_type === "hourly" ? qty : null);

  const qRes = await env.DB.prepare(
    `INSERT INTO quotations (quotation_code, client_id, project_name, created_date, contract_type, fee_mode, total_amount_cents, unit_price_cents, quantity, notes, status, is_direct)
     VALUES (?, ?, ?, COALESCE(?, date('now')), ?, ?, ?, ?, ?, ?, 'approved', 1)`
  ).bind(genCode("Q"), b.client_id, b.project_name, nz(b.start_date), b.contract_type, feeModeVal, total,
         nz(b.unit_price_cents), qty, nz(b.notes)).run();

  const oRes = await env.DB.prepare(
    `INSERT INTO orders (order_code, quotation_id, client_id, project_name, contract_type, fee_mode, start_date, deadline,
       staff_eta_date, client_promised_date, estimated_hours, rate_estimated, total_amount_cents, notes, status)
     VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, date('now')), ?, ?, ?, ?, 1, ?, ?, 'in_progress')`
  ).bind(genCode("JOB"), qRes.meta.last_row_id, b.client_id, b.project_name, b.contract_type, feeModeVal,
         nz(b.start_date), nz(b.deadline), nz(b.staff_eta_date), nz(b.client_promised_date),
         nz(estHours), total, nz(b.notes)).run();

  return json({ success: true, order_id: oRes.meta.last_row_id, project_name: b.project_name });
}

async function closeBillingCycle(request, env) {
  const { order_id, period_start, period_end } = await request.json();
  if (!order_id || !period_start || !period_end) return json({ error: "Thiếu order_id/period_start/period_end" }, 400);

  const order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(order_id).first();
  if (!order) return json({ error: "Không tìm thấy đơn hàng" }, 404);

  const { results: doneTasks } = await env.DB.prepare(
    `SELECT * FROM tasks WHERE order_id = ? AND status = 'completed' AND billing_cycle_id IS NULL`
  ).bind(order_id).all();

  if (doneTasks.length === 0) return json({ error: "Không có Task nào đã hoàn thành và chưa được chốt kỳ trước đó" }, 400);

  const totalClient = doneTasks.reduce((s, t) => s + Math.round(t.hours * t.client_rate_cents), 0);
  const totalStaff = doneTasks.reduce((s, t) => s + Math.round(t.hours * t.staff_rate_cents), 0);
  const transferFee = feeMode(order) === "client" ? Math.round(totalClient * 0.05) : 0;

  const res = await env.DB.prepare(
    `INSERT INTO billing_cycles (order_id, period_start, period_end, total_client_amount_cents, total_staff_amount_cents, transfer_fee_cents)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(order_id, period_start, period_end, totalClient, totalStaff, transferFee).run();
  const cycleId = res.meta.last_row_id;

  for (const t of doneTasks) {
    await env.DB.prepare(`UPDATE tasks SET billing_cycle_id = ? WHERE task_id = ?`).bind(cycleId, t.task_id).run();
  }

  // Tự động tạo Hóa đơn NHÁP (chưa gửi) gắn với kỳ chốt này
  const invoice_code = "HD-NHAP-" + cycleId;
  const invRes = await env.DB.prepare(
    `INSERT INTO invoices (invoice_code, order_id, client_id, base_amount_cents, transfer_fee_cents, total_amount_cents, status)
     VALUES (?, ?, ?, ?, ?, ?, 'delivered_pending')`
  ).bind(invoice_code, order_id, order.client_id, totalClient, transferFee, totalClient + transferFee).run();
  const invoiceId = invRes.meta.last_row_id;

  await env.DB.prepare(`UPDATE billing_cycles SET invoice_id = ? WHERE cycle_id = ?`).bind(invoiceId, cycleId).run();

  return json({
    success: true, cycle_id: cycleId, total_client_amount_cents: totalClient,
    total_staff_amount_cents: totalStaff, task_count: doneTasks.length,
    invoice_id: invoiceId, invoice_code
  });
}

async function checkFixedOrderInvoice(request, env) {
  const { order_id } = await request.json();
  if (!order_id) return json({ error: "Thiếu order_id" }, 400);

  const order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(order_id).first();
  if (!order || order.contract_type !== "fixed") return json({ created: false });

  const existing = await env.DB.prepare("SELECT invoice_id FROM invoices WHERE order_id = ? LIMIT 1").bind(order_id).first();
  if (existing) return json({ created: false, reason: "Đơn hàng này đã có hóa đơn" });

  const { results: staffRows } = await env.DB.prepare(
    `SELECT * FROM order_staff_payout WHERE order_id = ?`
  ).bind(order_id).all();
  if (staffRows.length === 0) return json({ created: false, reason: "Chưa có nhân viên nào trong đơn hàng" });
  const allDone = staffRows.every((r) => r.completed === 1);
  if (!allDone) return json({ created: false, reason: "Còn nhân viên chưa hoàn thành" });

  const baseAmount = order.total_amount_cents || 0;
  const transferFee = feeMode(order) === "client" ? Math.round(baseAmount * 0.05) : 0;
  const invoice_code = "HD-NHAP-DH" + order_id;

  const invRes = await env.DB.prepare(
    `INSERT INTO invoices (invoice_code, order_id, client_id, base_amount_cents, transfer_fee_cents, total_amount_cents, status)
     VALUES (?, ?, ?, ?, ?, ?, 'delivered_pending')`
  ).bind(invoice_code, order_id, order.client_id, baseAmount, transferFee, baseAmount + transferFee).run();

  return json({ created: true, invoice_id: invRes.meta.last_row_id, invoice_code });
}

async function getInvoiceDetail(request, env, url) {
  const id = url.searchParams.get("id");
  if (!id) return json({ error: "Thiếu id" }, 400);

  const invoice = await env.DB.prepare("SELECT * FROM invoices WHERE invoice_id = ?").bind(id).first();
  if (!invoice) return json({ error: "Không tìm thấy hóa đơn" }, 404);

  const client = await env.DB.prepare("SELECT company_name, email, accountant_email, address FROM clients WHERE client_id = ?").bind(invoice.client_id).first();
  const order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(invoice.order_id).first();

  let lineItems = [];
  if (order && order.contract_type === "hourly") {
    const cycle = await env.DB.prepare("SELECT cycle_id FROM billing_cycles WHERE invoice_id = ?").bind(invoice.invoice_id).first();
    if (cycle) {
      const { results: tasks } = await env.DB.prepare(
        `SELECT t.task_name, t.hours, t.client_rate_cents, s.full_name AS staff_name
         FROM tasks t JOIN staff s ON s.staff_id = t.staff_id
         WHERE t.billing_cycle_id = ? ORDER BY t.task_id`
      ).bind(cycle.cycle_id).all();
      lineItems = tasks.map((t) => ({
        task_name: t.task_name, staff_name: t.staff_name, hours: t.hours,
        rate_cents: t.client_rate_cents, amount_cents: Math.round(t.hours * t.client_rate_cents)
      }));
    }
  } else if (order) {
    lineItems = [{ task_name: "Lump sum — full project scope", staff_name: "", hours: null, rate_cents: null, amount_cents: invoice.base_amount_cents }];
  }

  return json({
    invoice, client_name: client?.company_name,
    client_email: client?.accountant_email || client?.email, // ưu tiên email kế toán KH nếu có
    client_address: client?.address,
    project_name: order?.project_name, contract_type: order?.contract_type, line_items: lineItems
  });
}

async function backupAll(env) {
  const tableNames = Object.keys(TABLES);
  const backup = { generated_at: new Date().toISOString(), tables: {} };
  for (const t of tableNames) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${t}`).all();
    backup.tables[t] = results;
  }
  return json(backup);
}

async function getReport(request, env, url) {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!from || !to) return json({ error: "Thiếu khoảng thời gian (from, to)" }, 400);

  const revenue = await env.DB.prepare(
    `SELECT COALESCE(SUM(total_amount_cents),0) AS v FROM invoices WHERE status = 'paid' AND paid_date BETWEEN ? AND ?`
  ).bind(from, to).first();

  const mgmtFee = await env.DB.prepare(
    `SELECT COALESCE(SUM(p.management_fee_cents),0) AS v
     FROM payouts p JOIN invoices i ON p.invoice_id = i.invoice_id
     WHERE i.paid_date BETWEEN ? AND ?`
  ).bind(from, to).first();

  const staffPaid = await env.DB.prepare(
    `SELECT COALESCE(SUM(net_amount_cents),0) AS v FROM payouts WHERE status = 'paid' AND payout_date BETWEEN ? AND ?`
  ).bind(from, to).first();

  const taxFund = await env.DB.prepare(
    `SELECT COALESCE(SUM(p.tax_withheld_cents),0) AS v
     FROM payouts p JOIN invoices i ON p.invoice_id = i.invoice_id
     WHERE i.paid_date BETWEEN ? AND ?`
  ).bind(from, to).first();

  const badDebt = await env.DB.prepare(
    `SELECT p.payout_id, p.net_amount_cents, p.order_id, s.full_name AS staff_name, o.project_name, c.company_name
     FROM payouts p
     JOIN staff s ON s.staff_id = p.staff_id
     JOIN orders o ON o.order_id = p.order_id
     JOIN clients c ON c.client_id = o.client_id
     WHERE p.case_type = 'bad_debt'`
  ).all();

  return json({
    from, to,
    revenue_received_cents: revenue.v,
    management_fee_cents: mgmtFee.v,
    staff_paid_cents: staffPaid.v,
    tax_fund_cents: taxFund.v,
    net_cashflow_cents: revenue.v - staffPaid.v - taxFund.v,
    bad_debt_list: badDebt.results
  });
}

// ================= BÁO CÁO TÀI CHÍNH (quy đổi VND theo tỷ giá TỪNG giao dịch) =================
// 1) Nhận thanh toán từ KH: hóa đơn Đã thanh toán, lọc theo Ngày nhận tiền, tỷ giá = invoices.rate_actual
// 2) Chi trả nhân viên: thù lao Đã chi, lọc theo Ngày chi, tỷ giá = payouts.rate_payout
// 3) Chi phí: phí chuyển tiền 5% (đơn "Ecofree chịu phí") + thuế 7% đã giữ của NV = GTGT 5% + TNCN 2%
// 4) Công ty còn lại = (1) − (2) − (3)
function toVnd(cents, rate) { return rate ? Math.round((cents / 100) * rate) : null; }
async function getFinanceReport(request, env, url) {
  const from = url.searchParams.get("from"), to = url.searchParams.get("to");
  if (!from || !to) return json({ error: "Thiếu khoảng thời gian (from, to)" }, 400);
  const hoursOf = async (sql, ...args) => (await env.DB.prepare(sql).bind(...args).first()).h || 0;

  // ---- 1. Thu từ khách hàng ----
  const { results: invs } = await env.DB.prepare(
    `SELECT i.*, o.project_name, o.contract_type, COALESCE(o.fee_mode, o.fee_payer, 'client') AS fee_mode, c.company_name
     FROM invoices i JOIN orders o ON o.order_id = i.order_id JOIN clients c ON c.client_id = i.client_id
     WHERE i.status = 'paid' AND i.paid_date BETWEEN ? AND ? ORDER BY c.company_name, i.paid_date`
  ).bind(from, to).all();
  const receipts = [], expenses = [];
  for (const i of invs) {
    const hours = i.contract_type === "hourly"
      ? await hoursOf(`SELECT SUM(t.hours) AS h FROM tasks t JOIN billing_cycles bc ON bc.cycle_id = t.billing_cycle_id WHERE bc.invoice_id = ?`, i.invoice_id)
      : await hoursOf(`SELECT SUM(hours) AS h FROM tasks WHERE order_id = ?`, i.order_id);
    receipts.push({ date: i.paid_date, client: i.company_name, project: i.project_name, invoice_id: i.invoice_id, invoice_code: i.invoice_code,
      hours, aud_cents: i.total_amount_cents, rate: i.rate_actual, vnd: toVnd(i.total_amount_cents, i.rate_actual) });
    if (i.fee_mode === "ecofree") {
      const fee = Math.round(i.total_amount_cents * 0.05);
      expenses.push({ date: i.paid_date, type: "transfer_fee", party: i.company_name, project: i.project_name,
        base_cents: i.total_amount_cents, aud_cents: fee, rate: i.rate_actual, vnd: toVnd(fee, i.rate_actual) });
    }
  }

  // ---- 2. Chi trả nhân viên ----
  const { results: pays } = await env.DB.prepare(
    `SELECT p.*, s.nickname, s.full_name, o.project_name, o.contract_type, c.company_name
     FROM payouts p JOIN staff s ON s.staff_id = p.staff_id JOIN orders o ON o.order_id = p.order_id JOIN clients c ON c.client_id = o.client_id
     WHERE p.status = 'paid' AND p.payout_date BETWEEN ? AND ? ORDER BY COALESCE(s.nickname, s.full_name), p.payout_date`
  ).bind(from, to).all();
  const staffPayments = [];
  for (const p of pays) {
    const hours = p.contract_type === "hourly" && p.invoice_id
      ? await hoursOf(`SELECT SUM(t.hours) AS h FROM tasks t JOIN billing_cycles bc ON bc.cycle_id = t.billing_cycle_id WHERE bc.invoice_id = ? AND t.staff_id = ?`, p.invoice_id, p.staff_id)
      : await hoursOf(`SELECT SUM(hours) AS h FROM tasks WHERE order_id = ? AND staff_id = ?`, p.order_id, p.staff_id);
    const staffName = p.nickname || p.full_name;
    staffPayments.push({ date: p.payout_date, staff: staffName, client: p.company_name, project: p.project_name, hours,
      aud_cents: p.net_amount_cents, rate: p.rate_payout, vnd: p.net_amount_vnd ?? toVnd(p.net_amount_cents, p.rate_payout) });
    if (p.tax_withheld_cents > 0) { // 7% đã giữ lại = GTGT 5% + TNCN 2% (tính trên số tiền trước thuế)
      const base = p.net_amount_cents + p.tax_withheld_cents;
      const vat = Math.round(base * 0.05), pit = p.tax_withheld_cents - vat;
      expenses.push({ date: p.payout_date, type: "vat", party: staffName, project: p.project_name, base_cents: base, aud_cents: vat, rate: p.rate_payout, vnd: toVnd(vat, p.rate_payout) });
      expenses.push({ date: p.payout_date, type: "pit", party: staffName, project: p.project_name, base_cents: base, aud_cents: pit, rate: p.rate_payout, vnd: toVnd(pit, p.rate_payout) });
    }
  }
  expenses.sort((a, b) => (a.date || "").localeCompare(b.date || ""));

  const sum = (arr, k) => arr.reduce((s, x) => s + (x[k] || 0), 0);
  const missing = (arr) => arr.filter((x) => x.vnd === null).length;
  const totals = {
    received_aud: sum(receipts, "aud_cents"), received_vnd: sum(receipts, "vnd"),
    staff_aud: sum(staffPayments, "aud_cents"), staff_vnd: sum(staffPayments, "vnd"),
    expense_aud: sum(expenses, "aud_cents"), expense_vnd: sum(expenses, "vnd"),
    missing_rates: missing(receipts) + missing(staffPayments) + missing(expenses),
  };
  totals.company_aud = totals.received_aud - totals.staff_aud - totals.expense_aud;
  totals.company_vnd = totals.received_vnd - totals.staff_vnd - totals.expense_vnd;
  return json({ from, to, receipts, staff_payments: staffPayments, expenses, totals });
}

async function calcPayout(request, env) {
  const { payout_id } = await request.json();
  if (!payout_id) return json({ error: "Thiếu payout_id" }, 400);
  const p = await env.DB.prepare("SELECT * FROM payouts WHERE payout_id = ?").bind(payout_id).first();
  if (!p) return json({ error: "Không tìm thấy payout" }, 404);
  const order = await env.DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(p.order_id).first();
  const staff = await env.DB.prepare("SELECT * FROM staff WHERE staff_id = ?").bind(p.staff_id).first();
  if (!order || !staff) return json({ error: "Thiếu dữ liệu Đơn hàng hoặc Nhân viên liên quan" }, 400);

  let management_fee_cents = 0, tax_withheld_cents = 0, net_amount_cents = 0;

  if (p.case_type === "client_paid") {
    const gross = p.gross_amount_cents;
    const mode = feeMode(order);
    const afterTransferFee = mode === "ecofree" ? Math.round(gross * 0.95) : gross;
    const feeRate = staffFeeRate(staff) / 100;
    const afterMgmtFee = Math.round(afterTransferFee * (1 - feeRate));
    management_fee_cents = afterTransferFee - afterMgmtFee;
    tax_withheld_cents = Math.round(afterMgmtFee * 0.07);
    net_amount_cents = afterMgmtFee - tax_withheld_cents;
  } else if (p.case_type === "bad_debt") {
    const hours = order.estimated_hours || 0;
    net_amount_cents = Math.round(0.5 * hours * staff.avg_hourly_rate_cents);
  } else {
    return json({ error: "case_type không hợp lệ" }, 400);
  }

  await env.DB.prepare(
    `UPDATE payouts SET management_fee_cents = ?, tax_withheld_cents = ?, net_amount_cents = ? WHERE payout_id = ?`
  ).bind(management_fee_cents, tax_withheld_cents, net_amount_cents, payout_id).run();

  return json({ success: true, management_fee_cents, tax_withheld_cents, net_amount_cents });
}
