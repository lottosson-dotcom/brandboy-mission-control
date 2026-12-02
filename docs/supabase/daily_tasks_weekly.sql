-- =============================================================================
-- DAILY TASKS: "Every morning" or "Mondays only"
-- =============================================================================
-- Run this ONCE in Supabase → SQL Editor → New query → paste → Run, BEFORE the
-- matching update goes live. It adds the "how often" setting to each task.
-- Every existing task stays "every morning" until Lars changes it.
-- Safe to run twice.
-- =============================================================================

alter table public.daily_tasks
  add column if not exists frequency text not null default 'daily';

alter table public.daily_tasks
  drop constraint if exists daily_tasks_frequency_check;

alter table public.daily_tasks
  add constraint daily_tasks_frequency_check check (frequency in ('daily', 'weekly'));
