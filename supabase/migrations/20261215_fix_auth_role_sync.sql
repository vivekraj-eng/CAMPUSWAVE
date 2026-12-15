-- ========================================================
-- CAMPUSWAVE MIGRATION: FIX AUTH ROLE SYNC & SECURITY HARDENING
-- Migration: 20261215_fix_auth_role_sync.sql
-- ========================================================

-- 1. Harden get_user_role() with fixed search_path
CREATE OR REPLACE FUNCTION public.get_user_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT role::text FROM public.profiles WHERE id = auth.uid();
$$;

-- 2. Allow trusted SECURITY DEFINER role sync to update profiles.role
--    while still blocking direct client role tampering
CREATE OR REPLACE FUNCTION public.check_profile_role_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role THEN
    IF current_setting('campuswave.syncing_staff_role', true) = 'on' THEN
      RETURN NEW;
    END IF;
    IF COALESCE(public.get_user_role(), '') <> 'admin' THEN
      RAISE EXCEPTION 'Access Denied: Only Station Administrators can modify user authorization roles.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- 3. Update sync_authorized_staff_role() to set transaction-local bypass flag
CREATE OR REPLACE FUNCTION public.sync_authorized_staff_role()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_user_id UUID;
  v_email TEXT;
  v_staff_role public.user_role;
  v_target_role public.user_role := 'student';
  v_full_name TEXT;
  v_updated_profile public.profiles%ROWTYPE;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'message', 'Unauthenticated session', 'role', 'anon');
  END IF;

  SELECT lower(trim(email)), COALESCE(raw_user_meta_data->>'full_name', split_part(lower(trim(email)), '@', 1))
  INTO v_email, v_full_name
  FROM auth.users
  WHERE id = v_user_id;

  IF v_email IS NOT NULL THEN
    SELECT role INTO v_staff_role
    FROM public.authorized_staff
    WHERE lower(trim(email)) = v_email AND is_active = true
    LIMIT 1;

    IF v_staff_role IS NOT NULL THEN
      v_target_role := v_staff_role;
    END IF;
  END IF;

  -- Mark transaction-local flag so trg_prevent_role_escalation permits authoritative sync
  PERFORM set_config('campuswave.syncing_staff_role', 'on', true);

  INSERT INTO public.profiles (id, email, full_name, role)
  VALUES (v_user_id, COALESCE(v_email, ''), COALESCE(v_full_name, 'Listener'), v_target_role)
  ON CONFLICT (id) DO UPDATE
    SET role = v_target_role,
        updated_at = NOW()
  RETURNING * INTO v_updated_profile;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', v_user_id,
    'email', v_email,
    'role', v_target_role
  );
END;
$$;

-- 4. Restrict direct RPC execution on internal trigger functions
REVOKE ALL ON FUNCTION public.check_profile_role_update() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_initial_owner_staff() FROM PUBLIC, anon, authenticated;

-- Restrict sync_authorized_staff_role() strictly to authenticated sessions
REVOKE ALL ON FUNCTION public.sync_authorized_staff_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_authorized_staff_role() TO authenticated;

-- 5. Ensure radio_now_playing allows RJ/Admin upsert when row 1 is missing
DROP POLICY IF EXISTS "RJ/Admin insert now playing" ON public.radio_now_playing;
CREATE POLICY "RJ/Admin insert now playing" ON public.radio_now_playing
  FOR INSERT WITH CHECK (public.get_user_role() IN ('rj', 'admin'));
