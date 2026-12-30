-- Follow-up ownership (ผู้ติดตามต่ออายุ), split by car brand, kept SEPARATE from
-- owner_id so the original sale credit & commission stay with whoever sold the
-- policy (พี่มุก). The follow-up owner (e.g. เจน for her brand share) can see and
-- work the customer's renewal queue; when they close a renewal the app moves
-- ownership to them (handled in app code), but historical policies are untouched
-- here. null followup_owner_id = the sale owner follows up their own customer.
alter table customers add column if not exists followup_owner_id uuid references profiles(id);
create index if not exists customers_followup_owner_idx on customers(followup_owner_id);

-- Who actually pressed "ต่ออายุ" on a policy (the follow-up person). This records
-- เจน's renewal work WITHOUT moving the customer: the customer stays with the
-- sale owner (พี่มุก), so sales credit & history don't shift, but we can still
-- report how many renewals each follow-up person closed.
alter table policies add column if not exists renewed_by_id uuid references profiles(id);
create index if not exists policies_renewed_by_idx on policies(renewed_by_id);

-- Security-definer lookup so RLS can test the follow-up owner without recursing
-- into the customers policy (same pattern as customer_owner_id).
create or replace function customer_followup_owner_id(p_customer_id uuid)
returns uuid language sql stable security definer set search_path = public as $$
  select followup_owner_id from customers where id = p_customer_id;
$$;

-- ===== customers: add "or follow-up owner" to read & update =====
drop policy customers_select on customers;
create policy customers_select on customers for select using (
  current_user_role() = 'manager'
  or owner_id = auth.uid()
  or followup_owner_id = auth.uid()
  or (current_user_role() = 'accounting' and customer_has_win_policy(customers.id))
  or (current_user_role() = 'support' and owner_id = current_user_supports())
  or customer_has_claim(customers.id)
  or (current_user_role() = 'sales' and is_shared)
);
drop policy customers_update on customers;
create policy customers_update on customers for update
  using (current_user_role() = 'manager' or owner_id = auth.uid()
         or followup_owner_id = auth.uid()
         or (current_user_role() = 'support' and owner_id = current_user_supports())
         or (current_user_role() = 'sales' and is_shared))
  with check (current_user_role() = 'manager' or owner_id = auth.uid()
         or followup_owner_id = auth.uid()
         or (current_user_role() = 'support' and owner_id = current_user_supports())
         or (current_user_role() = 'sales' and is_shared));

-- ===== policies: follow-up owner may read / add (renew) / edit / delete =====
drop policy policies_select on policies;
create policy policies_select on policies for select using (
  current_user_role() = 'manager'
  or customer_owner_id(policies.customer_id) = auth.uid()
  or customer_followup_owner_id(policies.customer_id) = auth.uid()
  or (current_user_role() = 'accounting' and deal_status = 'win')
  or (current_user_role() = 'support' and customer_owner_id(policies.customer_id) = current_user_supports())
  or (current_user_role() = 'sales' and customer_is_shared(policies.customer_id))
);
drop policy policies_insert on policies;
create policy policies_insert on policies for insert with check (
  current_user_role() = 'manager'
  or customer_owner_id(policies.customer_id) = auth.uid()
  or customer_followup_owner_id(policies.customer_id) = auth.uid()
  or (current_user_role() = 'support' and customer_owner_id(policies.customer_id) = current_user_supports())
  or (current_user_role() = 'sales' and customer_is_shared(policies.customer_id))
);
drop policy policies_update on policies;
create policy policies_update on policies for update
  using (
    current_user_role() = 'manager' or customer_owner_id(policies.customer_id) = auth.uid()
    or customer_followup_owner_id(policies.customer_id) = auth.uid()
    or (current_user_role() = 'accounting' and deal_status = 'win')
    or (current_user_role() = 'support' and customer_owner_id(policies.customer_id) = current_user_supports())
    or (current_user_role() = 'sales' and customer_is_shared(policies.customer_id))
  )
  with check (
    current_user_role() = 'manager' or customer_owner_id(policies.customer_id) = auth.uid()
    or customer_followup_owner_id(policies.customer_id) = auth.uid()
    or (current_user_role() = 'accounting' and deal_status = 'win')
    or (current_user_role() = 'support' and customer_owner_id(policies.customer_id) = current_user_supports())
    or (current_user_role() = 'sales' and customer_is_shared(policies.customer_id))
  );
drop policy policies_delete on policies;
create policy policies_delete on policies for delete using (
  current_user_role() = 'manager'
  or customer_owner_id(policies.customer_id) = auth.uid()
  or customer_followup_owner_id(policies.customer_id) = auth.uid()
  or (current_user_role() = 'support' and customer_owner_id(policies.customer_id) = current_user_supports())
  or (current_user_role() = 'sales' and customer_is_shared(policies.customer_id))
);

-- ===== follow-up notes: follow-up owner may read & add call notes =====
drop policy follow_up_notes_select on follow_up_notes;
create policy follow_up_notes_select on follow_up_notes for select using (
  current_user_role() = 'manager'
  or customer_owner_id(follow_up_notes.customer_id) = auth.uid()
  or customer_followup_owner_id(follow_up_notes.customer_id) = auth.uid()
  or (current_user_role() = 'support' and customer_owner_id(follow_up_notes.customer_id) = current_user_supports())
  or (current_user_role() = 'sales' and customer_is_shared(follow_up_notes.customer_id))
);
drop policy follow_up_notes_insert on follow_up_notes;
create policy follow_up_notes_insert on follow_up_notes for insert with check (
  author_id = auth.uid()
  and (current_user_role() = 'manager'
       or customer_owner_id(follow_up_notes.customer_id) = auth.uid()
       or customer_followup_owner_id(follow_up_notes.customer_id) = auth.uid()
       or (current_user_role() = 'support' and customer_owner_id(follow_up_notes.customer_id) = current_user_supports())
       or (current_user_role() = 'sales' and customer_is_shared(follow_up_notes.customer_id)))
);

-- ===== renewal outcome: let the follow-up owner mark ต่อแล้ว/ไม่ต่อ too =====
create or replace function set_renewal_outcome(p_policy_id uuid, p_outcome renewal_outcome, p_reason text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_owner uuid;
  v_followup uuid;
begin
  select c.owner_id, c.followup_owner_id into v_owner, v_followup
  from policies p join customers c on c.id = p.customer_id
  where p.id = p_policy_id;

  if v_owner is null then
    raise exception 'Policy not found';
  end if;
  if current_user_role() <> 'manager' and v_owner <> auth.uid()
     and (v_followup is null or v_followup <> auth.uid()) then
    raise exception 'Only the customer owner, follow-up owner, or a manager can set renewal outcome';
  end if;

  update policies
  set renewal_outcome = p_outcome,
      not_renewed_reason = case when p_outcome = 'not_renewed' then p_reason else null end
  where id = p_policy_id;
end;
$$;
grant execute on function set_renewal_outcome(uuid, renewal_outcome, text) to authenticated;
