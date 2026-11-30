-- Migração idempotente: contas, fichas privadas e imagens.
-- Execute no SQL Editor do Supabase. Compatível com bancos criados por
-- setup-supabase.sql e com bancos que já possuem fichas publicadas.

-- ---------------------------------------------------------------------------
-- 1. Contas de jogadores
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.desordem_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handle TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT,
  recovery_created_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_desordem_users_handle_lower
  ON public.desordem_users (lower(handle));
CREATE UNIQUE INDEX IF NOT EXISTS idx_desordem_users_email_lower
  ON public.desordem_users (lower(email));

-- ---------------------------------------------------------------------------
-- 2. Sessões (somente o hash do token é persistido)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.desordem_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES public.desordem_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_desordem_sessions_user_id
  ON public.desordem_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_desordem_sessions_expires_at
  ON public.desordem_sessions (expires_at);

-- ---------------------------------------------------------------------------
-- 3. Códigos de recuperação de acesso (hash + uso único)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.desordem_recovery_codes (
  code_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES public.desordem_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_desordem_recovery_codes_user_id
  ON public.desordem_recovery_codes (user_id);

-- ---------------------------------------------------------------------------
-- 4. Propriedade e privacidade das fichas (compatível com fichas existentes)
-- ---------------------------------------------------------------------------
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS image_path TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'sheets_owner_id_fkey' AND conrelid = 'public.sheets'::regclass
  ) THEN
    ALTER TABLE public.sheets
      ADD CONSTRAINT sheets_owner_id_fkey
      FOREIGN KEY (owner_id) REFERENCES public.desordem_users(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_sheets_owner_id ON public.sheets (owner_id);
CREATE INDEX IF NOT EXISTS idx_sheets_private_owner ON public.sheets (is_private, owner_id);

-- Fichas antigas permanecem públicas; nenhuma linha é removida ou alterada
-- além dos novos valores padrão.

-- RLS: a API usa service_role (que ignora RLS). Estas políticas protegem o
-- acesso direto via chave anon: fichas privadas nunca são expostas.
ALTER TABLE public.desordem_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desordem_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desordem_recovery_codes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Sheets are readable by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Sheets can be created by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Sheets can be updated by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Sheets can be deleted by everyone" ON public.sheets;

DROP POLICY IF EXISTS "Public sheets are readable by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Public sheets can be created by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Public sheets can be updated by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Public sheets can be deleted by everyone" ON public.sheets;

CREATE POLICY "Public sheets are readable by everyone" ON public.sheets
  FOR SELECT USING (is_private = FALSE);
-- Usuários autenticados podem criar fichas públicas com owner_id preenchido;
-- o backend (service_role) continua sendo a autoridade sobre a propriedade.
CREATE POLICY "Public sheets can be created by everyone" ON public.sheets
  FOR INSERT WITH CHECK (is_private = FALSE);
CREATE POLICY "Public sheets can be updated by everyone" ON public.sheets
  FOR UPDATE USING (is_private = FALSE) WITH CHECK (is_private = FALSE);
CREATE POLICY "Public sheets can be deleted by everyone" ON public.sheets
  FOR DELETE USING (is_private = FALSE);

-- ---------------------------------------------------------------------------
-- 5. Bucket privado para imagens de personagens
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'storage') THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES (
      'character-images',
      'character-images',
      FALSE,
      5242880,
      ARRAY['image/png', 'image/jpeg', 'image/webp']
    )
    ON CONFLICT (id) DO UPDATE SET
      public = FALSE,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;
  END IF;
END $$;
