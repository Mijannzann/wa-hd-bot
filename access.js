const { supabase } = require('./db');

const DAILY_LIMIT = 20;
const SPAM_WINDOW_SECONDS = 30;
const SPAM_BURST_THRESHOLD = 6;
const MAX_SPAM_STRIKES = 3;

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

async function getOrCreateSubscription(rawPhone) {
  const phone = normalizePhone(rawPhone);
  const { data: existing, error } = await supabase
    .from('subscriptions')
    .select('*')
    .eq('phone', phone)
    .maybeSingle();
  if (error) throw error;
  if (existing) return existing;

  const { data: inserted, error: insertErr } = await supabase
    .from('subscriptions')
    .insert({ phone, status: 'pending', spam_strikes: 0 })
    .select('*')
    .single();
  if (insertErr) throw insertErr;
  return inserted;
}

async function countTodayUsage(phone) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const { count, error } = await supabase
    .from('usage_logs')
    .select('*', { count: 'exact', head: true })
    .eq('phone', phone)
    .gte('created_at', startOfDay.toISOString());
  if (error) throw error;
  return count || 0;
}

async function checkSpam(phone) {
  const since = new Date(Date.now() - SPAM_WINDOW_SECONDS * 1000).toISOString();
  const { count, error } = await supabase
    .from('usage_logs')
    .select('*', { count: 'exact', head: true })
    .eq('phone', phone)
    .gte('created_at', since);
  if (error) throw error;
  return (count || 0) >= SPAM_BURST_THRESHOLD;
}

async function evaluateAccess(rawPhone) {
  const phone = normalizePhone(rawPhone);
  const sub = await getOrCreateSubscription(phone);

  if (sub.status === 'blocked') return { allowed: false, reason: 'blocked', sub };
  if (sub.status === 'pending') return { allowed: false, reason: 'pending', sub };
  if (sub.expires_at && new Date(sub.expires_at) <= new Date()) {
    await supabase
      .from('subscriptions')
      .update({ status: 'expired', updated_at: new Date().toISOString() })
      .eq('phone', phone);
    return { allowed: false, reason: 'expired', sub };
  }
  if (sub.status !== 'active') return { allowed: false, reason: sub.status, sub };

  if (await checkSpam(phone)) {
    const nextStrikes = (sub.spam_strikes || 0) + 1;
    const nextStatus = nextStrikes >= MAX_SPAM_STRIKES ? 'blocked' : 'active';
    await supabase
      .from('subscriptions')
      .update({
        spam_strikes: nextStrikes,
        status: nextStatus,
        blocked_reason: nextStatus === 'blocked' ? 'Auto-blocked: spam burst' : sub.blocked_reason,
        updated_at: new Date().toISOString(),
      })
      .eq('phone', phone);
    return {
      allowed: false,
      reason: nextStatus === 'blocked' ? 'auto_blocked' : 'rate_limited',
      strikes: nextStrikes,
      sub,
    };
  }

  const usedToday = await countTodayUsage(phone);
  if (usedToday >= DAILY_LIMIT) {
    return { allowed: false, reason: 'quota_exceeded', usedToday, limit: DAILY_LIMIT, sub };
  }
  return { allowed: true, phone, usedToday, remaining: DAILY_LIMIT - usedToday, sub };
}

async function recordUsage(rawPhone, mediaKind = 'video') {
  const phone = normalizePhone(rawPhone);
  const { error } = await supabase
    .from('usage_logs')
    .insert({ phone, media_kind: mediaKind });
  if (error) throw error;
}

module.exports = { evaluateAccess, recordUsage, normalizePhone };