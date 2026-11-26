# MMSubStudio — Coding Agent & Architecture Rules

## 1. Minimal Diff & Modular Extraction (No Full-File Rewrites)
- NEVER rewrite large monolith files (`src/hooks/useSubtitlePipeline.ts`, `server/routes/recapRoutes.ts`, `src/services/videoRenderService.ts`, `src/components/MovieRecapPanel.tsx`, `src/components/PipelinePanel.tsx`) from scratch.
- Extract new features or complex logic into focused helper modules under `src/utils/`, `src/services/`, or `server/services/`, and import them cleanly into existing files.
- Do NOT alter working UI layouts, styling, or unrelated features unless explicitly requested.

## 2. Windows OS & Local Environment Compatibility
- This app runs on Windows. NEVER hardcode Linux-only paths like `/tmp/...`. Always use Node's `os.tmpdir()` and `path.join()`.
- Always use `npm` as the package manager. NEVER run or approve scripts that force `pnpm` (e.g., `msedge-tts` preinstall).

## 3. Single Source of Truth (Settings & AI Models)
- NEVER silently override user-selected UI settings (chunk duration, batch size, TTS speed, provider routing) inside hooks or backend routes.
- Centralize all AI model identifiers (Gemini, Groq, GitHub Models) into a single shared configuration module instead of duplicating hardcoded model strings across files.

## 4. Strict BYOK & Security Hygiene
- Preserve the strict Bring-Your-Own-Key (BYOK) architecture where user keys are passed per-request from client state. Do NOT bypass it with hardcoded keys.
- NEVER log API keys, auth headers, or user session cookies (`cookiesText`, `bilibiliSessdata`) to console or debug log files.
- Validate remote media URLs against SSRF (block private/loopback IPs) before server-side fetching.

## 5. Storage Discipline & Backward Compatibility
- Keep `localStorage` strictly for lightweight settings, API key pools, and active pointers.
- Store heavy payloads (`segments`, `masterAnalysisCache`, audio chunks, media blobs) in `IndexedDB` scoped strictly by `projectId` so switching projects never wipes another project's cached media.
- Preserve backward compatibility when importing existing `.mmproj` project backup files.

## 6. Memory & Temp File Lifecycle Management
- Avoid loading large (>500MB) video files completely into browser RAM or 32-bit WASM heap when the local Express + Native FFmpeg backend is available.
- Every temporary file or directory created on the server (`recap_uploads`, `recap_pre_tts`, `recap_jobs`, `mm-subtitle-ytdlp`) MUST be registered for automatic Garbage Collection (startup + periodic TTL cleanup).

## 7. Burmese Localization & Recap Domain Quality
- All Burmese text outputs must strictly use standard Myanmar Unicode (never Zawgyi).
- Enforce `SeriesProfile` / `GlossaryEntry` character names and pronouns consistently across all translated chunks and recap beats.
- Maintain foreign-script leak cleanup guards so untranslated source characters do not leak into final Burmese SRT/ASS exports, and keep Movie Recap scripts in natural spoken Burmese (စကားပြေ/စကားပြော ပြေပြစ်မှု).

## 8. Verification & Reporting Protocol (Myanmar Language)
- After every code modification, run `npx tsc --noEmit` to verify there are zero TypeScript compilation errors.
- Always report back to the user in **natural Myanmar language** (keeping file paths and technical terms in English), summarizing: (1) which files were modified and why, and (2) exact step-by-step verification instructions.
