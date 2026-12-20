-- Sign-up can no longer make itself an admin.
--
-- handle_new_user() used to copy the role from raw_user_meta_data, which the
-- person signing up chooses (the anon key is public in the website). Now every
-- new account starts as 'employee'; createEmployee in Settings still sets the
-- chosen role right after, through the service role.
--
-- Also turn off "Allow new users to sign up" in Supabase → Authentication →
-- Sign In / Providers: staff accounts are created from Settings only.
--
-- Safe to run more than once. Existing profiles are not changed.

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, role)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', ''),
    'employee'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Check after running: no one you don't know should be admin.
-- SELECT id, full_name, role FROM public.profiles WHERE role = 'admin';
