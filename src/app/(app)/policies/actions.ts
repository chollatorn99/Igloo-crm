"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { logActivity } from "@/lib/activity";

// Readable "ลูกค้า (ประเภท)" label + premium for an activity summary.
async function policyLabel(
  supabase: Awaited<ReturnType<typeof createClient>>,
  policyId: string,
): Promise<{ name: string; category: string; premium: number; customerId: string | null }> {
  const { data } = await supabase
    .from("policies")
    .select("net_premium, customer:customers(id, name), category:policy_categories(name)")
    .eq("id", policyId)
    .single();
  const cust = data?.customer as unknown as { id: string; name: string } | null;
  const cat = data?.category as unknown as { name: string } | null;
  return {
    name: cust?.name ?? "-",
    category: cat?.name ?? "-",
    premium: Number(data?.net_premium ?? 0),
    customerId: cust?.id ?? null,
  };
}

// Next.js redacts thrown Server Action errors in production builds down to
// a generic message — only visible with dev-mode testing. Every action
// here returns { error } instead of throwing so the real message reaches
// the client. redirect() is unaffected (it's Next's own control-flow
// signal, not a regular thrown Error) so success paths are unchanged.
type ActionResult = { error?: string };

function numOrNull(v: FormDataEntryValue | null) {
  const s = String(v ?? "").trim();
  return s === "" ? null : Number(s);
}
function strOrNull(v: FormDataEntryValue | null) {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
}

// Coverage end must fall after the start — guards the recurring data-entry slip
// where พ.ร.บ. gets the same date for start and end (a zero-day policy).
function coverageDateError(formData: FormData): string | null {
  const cs = strOrNull(formData.get("coverage_start_date"));
  const ce = strOrNull(formData.get("coverage_end_date"));
  if (cs && ce && ce <= cs) return "วันหมดอายุต้องอยู่หลังวันเริ่มคุ้มครอง (ตรวจวันที่อีกครั้ง)";
  return null;
}

function addMonths(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}

// Build the monthly schedule rows for an installment plan: งวดที่ 1..N, due a
// month apart starting from the policy's coverage start (fallback: today).
async function generateInstallmentSchedule(
  supabase: Awaited<ReturnType<typeof createClient>>,
  policyId: string,
  months: number,
  amount: number | null,
  baseDate: string | null,
) {
  if (!months || months < 1) return;
  const base = baseDate ?? new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const rows = Array.from({ length: Math.min(months, 60) }, (_, i) => ({
    policy_id: policyId,
    installment_no: i + 1,
    due_date: addMonths(base, i),
    amount,
  }));
  await supabase.from("installment_payments").insert(rows);
}

export async function createPolicy(customerId: string, formData: FormData): Promise<ActionResult> {
  const supabase = await createClient();

  const dateErr = coverageDateError(formData);
  if (dateErr) return { error: dateErr };

  const { data, error } = await supabase
    .from("policies")
    .insert({
      customer_id: customerId,
      category_id: formData.get("category_id"),
      insurance_company: strOrNull(formData.get("insurance_company")),
      policy_detail: strOrNull(formData.get("policy_detail")),
      branch_name: strOrNull(formData.get("branch_name")),
      coverage_start_date: strOrNull(formData.get("coverage_start_date")),
      coverage_end_date: strOrNull(formData.get("coverage_end_date")),
      net_premium: numOrNull(formData.get("net_premium")),
      stamp_duty: numOrNull(formData.get("stamp_duty")) ?? 0,
      vat: numOrNull(formData.get("vat")) ?? 0,
      company_commission_rate: numOrNull(formData.get("company_commission_rate")),
      agent_id: strOrNull(formData.get("agent_id")),
      agent_commission_rate: numOrNull(formData.get("agent_commission_rate")),
      customer_discount_amount: numOrNull(formData.get("customer_discount_amount")) ?? 0,
      is_intercompany: formData.get("is_intercompany") === "on",
      is_installment: formData.get("is_installment") === "on",
      installment_months: numOrNull(formData.get("installment_months")),
      installment_amount: numOrNull(formData.get("installment_amount")),
      installment_with: strOrNull(formData.get("installment_with")),
      installment_interest_rate: numOrNull(formData.get("installment_interest_rate")) ?? 0,
      notes: strOrNull(formData.get("notes")),
    })
    .select("id")
    .single();

  if (error) return { error: error.message };

  // Installment plan → lay out the monthly schedule rows for the tracking page.
  if (formData.get("is_installment") === "on") {
    const months = Number(numOrNull(formData.get("installment_months")) ?? 0);
    const perMonth = numOrNull(formData.get("installment_amount"));
    await generateInstallmentSchedule(supabase, data.id, months, perMonth, strOrNull(formData.get("coverage_start_date")));
  }

  // Optionally issue the compulsory พ.ร.บ. alongside the voluntary motor policy,
  // ticked on the same form, so staff enter both in one go.
  if (formData.get("with_prb") === "on") {
    const { data: prbCat } = await supabase.from("policy_categories").select("id").eq("name", "พรบ.รถ").single();
    if (prbCat) {
      await supabase.from("policies").insert({
        customer_id: customerId,
        category_id: prbCat.id,
        insurance_company: strOrNull(formData.get("insurance_company")),
        policy_detail: strOrNull(formData.get("policy_detail")),
        branch_name: strOrNull(formData.get("branch_name")),
        coverage_start_date: strOrNull(formData.get("coverage_start_date")),
        coverage_end_date: strOrNull(formData.get("coverage_end_date")),
        net_premium: numOrNull(formData.get("prb_premium")) ?? 600,
        stamp_duty: 0,
        vat: 0,
        is_intercompany: formData.get("is_intercompany") === "on",
        notes: "พ.ร.บ. (ออกพร้อมประกันสมัครใจ)",
      });
    }
  }

  const lbl = await policyLabel(supabase, data.id);
  await logActivity(supabase, {
    action: "policy_created",
    summary: `เพิ่มกรมธรรม์: ${lbl.name} (${lbl.category})`,
    entityId: data.id,
    customerId: lbl.customerId,
  });

  redirect(`/policies/${data.id}`);
}

export async function updatePolicyDetails(policyId: string, formData: FormData): Promise<ActionResult> {
  const supabase = await createClient();

  const dateErr = coverageDateError(formData);
  if (dateErr) return { error: dateErr };

  // Sales enters the insurer commission % themselves; the derived baht
  // amount stays hidden from them in the UI (manager-only display).
  const { error } = await supabase
    .from("policies")
    .update({
      category_id: formData.get("category_id"),
      insurance_company: strOrNull(formData.get("insurance_company")),
      policy_detail: strOrNull(formData.get("policy_detail")),
      branch_name: strOrNull(formData.get("branch_name")),
      coverage_start_date: strOrNull(formData.get("coverage_start_date")),
      coverage_end_date: strOrNull(formData.get("coverage_end_date")),
      // วันแจ้งงาน — the date the dashboard counts the sale by (not coverage).
      closed_date: strOrNull(formData.get("closed_date")),
      net_premium: numOrNull(formData.get("net_premium")),
      stamp_duty: numOrNull(formData.get("stamp_duty")) ?? 0,
      vat: numOrNull(formData.get("vat")) ?? 0,
      total_collectible: numOrNull(formData.get("total_collectible")),
      withholding_tax_1pct: formData.get("withholding_tax_1pct") === "on",
      company_commission_rate: numOrNull(formData.get("company_commission_rate")),
      agent_id: strOrNull(formData.get("agent_id")),
      agent_commission_rate: numOrNull(formData.get("agent_commission_rate")),
      customer_discount_amount: numOrNull(formData.get("customer_discount_amount")) ?? 0,
      is_intercompany: formData.get("is_intercompany") === "on",
      is_installment: formData.get("is_installment") === "on",
      installment_months: numOrNull(formData.get("installment_months")),
      installment_amount: numOrNull(formData.get("installment_amount")),
      installment_with: strOrNull(formData.get("installment_with")),
      installment_interest_rate: numOrNull(formData.get("installment_interest_rate")) ?? 0,
      // Physical document tracking.
      policy_received: formData.get("policy_received") === "on",
      policy_received_date: strOrNull(formData.get("policy_received_date")),
      policy_sent: formData.get("policy_sent") === "on",
      tracking_number: strOrNull(formData.get("tracking_number")),
      sent_date: strOrNull(formData.get("sent_date")),
      notes: strOrNull(formData.get("notes")),
    })
    .eq("id", policyId);

  if (error) return { error: error.message };

  // If installment was just enabled (or edited) and no schedule exists yet,
  // lay it out. Existing schedules are left alone so paid rows aren't wiped.
  if (formData.get("is_installment") === "on") {
    const { count } = await supabase
      .from("installment_payments")
      .select("id", { count: "exact", head: true })
      .eq("policy_id", policyId);
    if (!count) {
      const months = Number(numOrNull(formData.get("installment_months")) ?? 0);
      const perMonth = numOrNull(formData.get("installment_amount"));
      await generateInstallmentSchedule(supabase, policyId, months, perMonth, strOrNull(formData.get("coverage_start_date")));
    }
  }

  revalidatePath(`/policies/${policyId}`);
  revalidatePath("/installments");
  return {};
}

// Delete a policy created by mistake (e.g. an accidental duplicate renewal).
// RLS (policies_delete) restricts this to the owner or a manager. Redirects
// back to the customer so the corrected policy list is shown.
export async function deletePolicy(policyId: string): Promise<ActionResult> {
  const supabase = await createClient();

  const { data: pol } = await supabase
    .from("policies")
    .select("customer_id, renewed_from_policy_id")
    .eq("id", policyId)
    .single();
  // Capture a readable label BEFORE deleting (the row is gone afterwards).
  const lbl = await policyLabel(supabase, policyId);
  const { error } = await supabase.from("policies").delete().eq("id", policyId);
  if (error) return { error: error.message };

  await logActivity(supabase, {
    action: "policy_deleted",
    summary: `ลบกรมธรรม์: ${lbl.name} (${lbl.category}) เบี้ย ${lbl.premium.toLocaleString()}`,
    entityId: policyId,
    customerId: pol?.customer_id ?? null,
  });

  // If this policy was a renewal, put the one it renewed back into the
  // reminder list — otherwise it stays flagged "ต่อแล้ว" and disappears from
  // /renewals even though there's no longer a current-year policy.
  if (pol?.renewed_from_policy_id) {
    await supabase.rpc("set_renewal_outcome", {
      p_policy_id: pol.renewed_from_policy_id,
      p_outcome: "pending",
      p_reason: null,
    });
    revalidatePath("/renewals");
  }

  const customerId = pol?.customer_id;
  if (customerId) revalidatePath(`/customers/${customerId}`);
  redirect(customerId ? `/customers/${customerId}` : "/customers");
}

export async function setDealStatus(policyId: string, status: "win" | "lost"): Promise<ActionResult> {
  const supabase = await createClient();

  if (status === "win") {
    const { data: policy } = await supabase
      .from("policies")
      .select("insurance_company, net_premium")
      .eq("id", policyId)
      .single();

    if (!policy?.insurance_company || policy.net_premium == null) {
      return { error: "ต้องกรอกบริษัทประกันและยอดประกันสุทธิก่อนปิดดีลเป็น Win" };
    }
  }

  // Stamp the conclusion date on Lost too (the win path gets it from the
  // DB trigger) so the dashboard's period filter/win-rate can place lost
  // deals in the right month.
  const update: { deal_status: string; closed_date?: string } =
    status === "lost" ? { deal_status: status, closed_date: new Date().toISOString().slice(0, 10) } : { deal_status: status };

  const { error } = await supabase.from("policies").update(update).eq("id", policyId);

  if (error) return { error: error.message };
  const lbl = await policyLabel(supabase, policyId);
  await logActivity(supabase, {
    action: status === "win" ? "deal_won" : "deal_lost",
    summary: `ปิดดีล ${status === "win" ? "Win" : "Lost"}: ${lbl.name} (${lbl.category})${status === "win" ? ` เบี้ย ${lbl.premium.toLocaleString()}` : ""}`,
    entityId: policyId,
    customerId: lbl.customerId,
  });
  revalidatePath(`/policies/${policyId}`);
  return {};
}

export async function reportPaymentTransfer(policyId: string, formData: FormData): Promise<ActionResult> {
  const supabase = await createClient();

  const method = strOrNull(formData.get("payment_method"));
  // Installments only apply to credit-card / pay-with-Igloo plans.
  const takesInstallments = method === "credit_card" || method === "installment_igloo";

  const { error } = await supabase
    .from("policies")
    .update({
      payment_status: "awaiting_verification",
      payment_reference: strOrNull(formData.get("payment_reference")),
      payment_date: strOrNull(formData.get("payment_date")),
      amount_received: numOrNull(formData.get("amount_received")),
      payment_method: method,
      installment_count: takesInstallments ? numOrNull(formData.get("installment_count")) : null,
      installment_amount:
        method === "installment_igloo" ? numOrNull(formData.get("installment_amount")) : null,
    })
    .eq("id", policyId);

  if (error) return { error: error.message };
  const lbl = await policyLabel(supabase, policyId);
  await logActivity(supabase, {
    action: "payment_reported",
    summary: `แจ้งชำระเงิน: ${lbl.name} (${lbl.category})`,
    entityId: policyId,
    customerId: lbl.customerId,
  });
  revalidatePath(`/policies/${policyId}`);
  return {};
}

export async function verifyPayment(
  policyId: string,
  decision: "verified" | "rejected",
  note?: string,
): Promise<ActionResult> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const { error } = await supabase
    .from("policies")
    .update({
      payment_status: decision,
      verified_by: user.id,
      verified_at: new Date().toISOString(),
      ...(note ? { notes: note } : {}),
    })
    .eq("id", policyId);

  if (error) return { error: error.message };
  const lbl = await policyLabel(supabase, policyId);
  await logActivity(supabase, {
    action: decision === "verified" ? "payment_verified" : "payment_rejected",
    summary: `${decision === "verified" ? "ยืนยันการชำระเงิน" : "สลิปไม่ผ่าน"}: ${lbl.name} (${lbl.category})`,
    entityId: policyId,
    customerId: lbl.customerId,
  });
  revalidatePath(`/policies/${policyId}`);
  return {};
}

// Add a year to a YYYY-MM-DD string, clamping Feb-29 -> Feb-28.
function addOneYear(dateStr: string | null): string | null {
  if (!dateStr) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return null;
  const ny = y + 1;
  // Feb 29 -> Feb 28 in a non-leap next year.
  const day = m === 2 && d === 29 && !(ny % 4 === 0 && (ny % 100 !== 0 || ny % 400 === 0)) ? 28 : d;
  return `${ny}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// "ต่ออายุ" = one year's renewal is a NEW policy row (1 policy = 1 yearly
// deal), never an overwrite — that keeps the old year's history and lets the
// new year count as fresh revenue. Clicking it means the deal is CLOSED: we
// clone the old policy's terms (insurer/premium/agent/commission), shift
// coverage +1 year, and create it as a Win closed today so it counts on the
// dashboard immediately. Premium/insurer/ประเภท stay editable afterward via
// the edit form (renewals often change terms). The old policy is flagged
// renewed in the same step.
export async function renewPolicy(policyId: string, formData?: FormData): Promise<ActionResult> {
  const supabase = await createClient();

  // วันแจ้งงาน chosen by sales drives the revenue date (closed_date) — the
  // dashboard counts by this, not by coverage start. Default: today (Thai).
  const reportDate =
    strOrNull(formData?.get("report_date") ?? null) ?? new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

  const { data: old, error: readErr } = await supabase
    .from("policies")
    .select(
      "customer_id, category_id, insurance_company, policy_detail, coverage_start_date, coverage_end_date, net_premium, stamp_duty, vat, company_commission_rate, agent_id, agent_commission_rate, customer_discount_amount",
    )
    .eq("id", policyId)
    .single();

  if (readErr || !old) return { error: readErr?.message ?? "ไม่พบกรมธรรม์เดิม" };

  // Guard: never renew a STALE policy. If this customer+category already has a
  // later-ending term, or something was already renewed from this exact policy,
  // renewing again just makes a duplicate of a year that already exists — which
  // is how old terms were being double-entered. Point staff at the latest one.
  const [{ data: alreadyRenewed }, { data: newerTerm }] = await Promise.all([
    supabase.from("policies").select("id").eq("renewed_from_policy_id", policyId).limit(1),
    old.coverage_end_date
      ? supabase
          .from("policies")
          .select("id")
          .eq("customer_id", old.customer_id)
          .eq("category_id", old.category_id)
          .eq("is_endorsement", false)
          .gt("coverage_end_date", old.coverage_end_date)
          .limit(1)
      : Promise.resolve({ data: null }),
  ]);
  if (alreadyRenewed && alreadyRenewed.length) {
    return { error: "กรมธรรม์ใบนี้เคยถูกต่ออายุไปแล้ว — ไปต่อจากกรมธรรม์ปีล่าสุดของลูกค้าแทน (ไม่งั้นจะได้ใบซ้ำ)" };
  }
  if (newerTerm && newerTerm.length) {
    return { error: "ลูกค้ามีกรมธรรม์ประเภทนี้ปีใหม่กว่าอยู่แล้ว — โปรดกด \"ต่ออายุ\" จากกรมธรรม์ใบล่าสุด (ไม่งั้นจะได้ใบซ้ำของปีเดิม)" };
  }

  // New coverage runs from where the old one ends; if unknown, leave blank.
  const newStart = old.coverage_end_date ?? null;
  const newEnd = addOneYear(old.coverage_end_date) ?? addOneYear(old.coverage_start_date);
  const oldYear = old.coverage_start_date ? old.coverage_start_date.slice(0, 4) : "";

  const { data: created, error: insErr } = await supabase
    .from("policies")
    .insert({
      customer_id: old.customer_id,
      category_id: old.category_id,
      insurance_company: old.insurance_company,
      policy_detail: old.policy_detail,
      coverage_start_date: newStart,
      coverage_end_date: newEnd,
      net_premium: old.net_premium,
      stamp_duty: old.stamp_duty ?? 0,
      vat: old.vat ?? 0,
      company_commission_rate: old.company_commission_rate,
      agent_id: old.agent_id,
      agent_commission_rate: old.agent_commission_rate,
      customer_discount_amount: old.customer_discount_amount ?? 0,
      renewed_from_policy_id: policyId,
      notes: `ต่ออายุจากกรมธรรม์ปี ${oldYear} — แก้ไขประเภท/บริษัท/เบี้ยได้ตามจริง`,
      // Closed the moment "ต่ออายุ" is pressed. The transitions trigger is
      // UPDATE-only, so on this fresh INSERT we set closed_date (= today, the
      // revenue-reporting date) and payment_status ourselves.
      deal_status: "win",
      closed_date: reportDate,
      reported_date: reportDate,
      payment_status: "awaiting_payment",
    })
    .select("id")
    .single();

  if (insErr || !created) return { error: insErr?.message ?? "สร้างกรมธรรม์ใหม่ไม่สำเร็จ" };

  // Flag the old policy renewed so it drops off the reminder list. Pass all
  // three params (p_reason: null) so PostgREST resolves the 3-arg overload
  // unambiguously — a 2-arg call clashes with the legacy 2-arg function.
  const { error: rpcErr } = await supabase.rpc("set_renewal_outcome", {
    p_policy_id: policyId,
    p_outcome: "renewed",
    p_reason: null,
  });
  // Non-fatal: the new policy already exists; surface but don't block.
  if (rpcErr) return { error: `สร้างกรมธรรม์ใหม่แล้ว แต่ติดธง 'ต่อแล้ว' ไม่สำเร็จ: ${rpcErr.message}` };

  // "เจนปิดได้ให้เป็นของเจน": if the person closing this renewal is the assigned
  // follow-up owner (brand split) rather than the sale owner, hand the customer
  // to them from here on. Past policies keep their records; only who owns the
  // customer going forward changes. (Only fires when follow-up != sale owner.)
  const { data: { user } } = await supabase.auth.getUser();
  const { data: cust } = await supabase
    .from("customers")
    .select("owner_id, followup_owner_id")
    .eq("id", old.customer_id)
    .single();
  if (user && cust && cust.followup_owner_id === user.id && cust.owner_id !== user.id) {
    await supabase.from("customers").update({ owner_id: user.id }).eq("id", old.customer_id);
  }

  const lbl = await policyLabel(supabase, created.id);
  await logActivity(supabase, {
    action: "renewed",
    summary: `ต่ออายุ (สร้างกรมธรรม์ปีใหม่): ${lbl.name} (${lbl.category}) เบี้ย ${lbl.premium.toLocaleString()}`,
    entityId: created.id,
    customerId: lbl.customerId,
  });

  revalidatePath("/renewals");
  redirect(`/policies/${created.id}`);
}

// Records the renewal follow-up outcome (Option B) — separate from
// deal_status so it never touches the historical Win/revenue. Goes through
// the set_renewal_outcome DB function, which enforces owner/manager scope.
export async function setRenewalOutcome(
  policyId: string,
  outcome: "pending" | "renewed" | "not_renewed",
  formData?: FormData,
): Promise<ActionResult> {
  const supabase = await createClient();
  // Only "ไม่ต่อ" carries a reason; the DB function clears it otherwise.
  const reason = outcome === "not_renewed" ? strOrNull(formData?.get("not_renewed_reason") ?? null) : null;
  const { error } = await supabase.rpc("set_renewal_outcome", {
    p_policy_id: policyId,
    p_outcome: outcome,
    p_reason: reason,
  });

  if (error) return { error: error.message };
  const lbl = await policyLabel(supabase, policyId);
  const verb = outcome === "renewed" ? "ต่อแล้ว (ไม่สร้างใหม่)" : outcome === "not_renewed" ? `ไม่ต่อ${reason ? ` — ${reason}` : ""}` : "ล้างสถานะต่ออายุ";
  await logActivity(supabase, {
    action: `renewal_${outcome}`,
    summary: `${verb}: ${lbl.name} (${lbl.category})`,
    entityId: policyId,
    customerId: lbl.customerId,
  });
  revalidatePath(`/policies/${policyId}`);
  revalidatePath("/renewals");
  return {};
}
