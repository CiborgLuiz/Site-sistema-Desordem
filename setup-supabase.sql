-- SQL para criar a tabela publica de fichas no Supabase.
-- Execute este script no SQL Editor do projeto Supabase.

CREATE TABLE IF NOT EXISTS public.sheets (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Propriedade, privacidade e imagem (compatíveis com fichas antigas).
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS image_path TEXT;

-- Se uma versao antiga criou createdAt/updatedAt sem aspas, o PostgreSQL
-- salvou como createdat/updatedat. Este bloco copia esses valores.
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE public.sheets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sheets' AND column_name = 'createdat'
  ) THEN
    EXECUTE 'UPDATE public.sheets SET created_at = COALESCE(createdat, created_at)';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sheets' AND column_name = 'updatedat'
  ) THEN
    EXECUTE 'UPDATE public.sheets SET updated_at = COALESCE(updatedat, updated_at)';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_sheets_updated_at ON public.sheets(updated_at DESC);

-- Campanhas compartilhadas: a ficha continua em sheets, e campaign_id fica
-- dentro do JSON da ficha para manter compatibilidade com versões antigas.
CREATE TABLE IF NOT EXISTS public.campaigns (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_campaigns_updated_at ON public.campaigns(updated_at DESC);

CREATE OR REPLACE FUNCTION public.set_campaigns_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_campaigns_updated_at ON public.campaigns;
CREATE TRIGGER set_campaigns_updated_at
BEFORE UPDATE ON public.campaigns
FOR EACH ROW
EXECUTE FUNCTION public.set_campaigns_updated_at();

ALTER TABLE public.campaigns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Campaigns are readable by everyone" ON public.campaigns;
DROP POLICY IF EXISTS "Campaigns can be created by everyone" ON public.campaigns;
DROP POLICY IF EXISTS "Campaigns can be updated by everyone" ON public.campaigns;
DROP POLICY IF EXISTS "Campaigns can be deleted by everyone" ON public.campaigns;
CREATE POLICY "Campaigns are readable by everyone" ON public.campaigns FOR SELECT USING (true);
CREATE POLICY "Campaigns can be created by everyone" ON public.campaigns FOR INSERT WITH CHECK (true);
CREATE POLICY "Campaigns can be updated by everyone" ON public.campaigns FOR UPDATE USING (true) WITH CHECK (true);
CREATE POLICY "Campaigns can be deleted by everyone" ON public.campaigns FOR DELETE USING (true);

CREATE OR REPLACE FUNCTION public.set_sheets_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_sheets_updated_at ON public.sheets;
CREATE TRIGGER set_sheets_updated_at
BEFORE UPDATE ON public.sheets
FOR EACH ROW
EXECUTE FUNCTION public.set_sheets_updated_at();

ALTER TABLE public.sheets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Enable read access for all users" ON public.sheets;
DROP POLICY IF EXISTS "Enable insert for all users" ON public.sheets;
DROP POLICY IF EXISTS "Enable update for all users" ON public.sheets;
DROP POLICY IF EXISTS "Enable delete for all users" ON public.sheets;

-- Fichas privadas nunca são expostas pelo acesso direto com a chave anon.
-- A API usa service_role e aplica a verificação de propriedade no backend.
DROP POLICY IF EXISTS "Sheets are readable by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Sheets can be created by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Sheets can be updated by everyone" ON public.sheets;
DROP POLICY IF EXISTS "Sheets can be deleted by everyone" ON public.sheets;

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

-- Tombstones de exclusao: impedem que caches locais de outros usuarios
-- recriem uma ficha que foi deletada publicamente.
CREATE TABLE IF NOT EXISTS public.deleted_sheets (
  id TEXT PRIMARY KEY,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.deleted_sheets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Deleted sheets readable by everyone" ON public.deleted_sheets;
CREATE POLICY "Deleted sheets readable by everyone" ON public.deleted_sheets
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "Deleted sheets insertable by everyone" ON public.deleted_sheets;
CREATE POLICY "Deleted sheets insertable by everyone" ON public.deleted_sheets
  FOR INSERT WITH CHECK (true);

DROP POLICY IF EXISTS "Deleted sheets deletable by everyone" ON public.deleted_sheets;
CREATE POLICY "Deleted sheets deletable by everyone" ON public.deleted_sheets
  FOR DELETE USING (true);

-- Contas de jogadores -------------------------------------------------------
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

CREATE TABLE IF NOT EXISTS public.desordem_recovery_codes (
  code_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES public.desordem_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_desordem_recovery_codes_user_id
  ON public.desordem_recovery_codes (user_id);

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

ALTER TABLE public.desordem_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desordem_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desordem_recovery_codes ENABLE ROW LEVEL SECURITY;

-- Bucket privado das imagens de personagens ---------------------------------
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
