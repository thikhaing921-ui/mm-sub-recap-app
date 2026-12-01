---
trigger: always_on
---

# MMSubStudio — Strict Engineering & Safety Rules (Antigravity IDE)

You are working on **MMSubStudio**, a production-ready local Burmese video subtitling & recap web application (React + Vite + TypeScript frontend, Node/Express + FFmpeg local server). The app is currently stable and actively used. **Preserving existing working functionality is strictly higher priority than refactoring or cleanup.**

## 1. Protected Core Files (DO NOT MODIFY unless explicitly instructed)
NEVER edit, refactor, reformat, or rename anything inside these working core files unless the user's prompt explicitly names them as edit targets:
- `src/config/aiModels.ts` (Single Source of Truth for all AI model chains)
- `src/services/aiTaskRouter.ts` (Option A Strict Model-First Key-Sweep & 3x 503 batch fallback)
- `src/utils/keyHealthStore.ts` (Per-key/model RPM vs RPD health store)
- `src/utils/modelFirstKeySweep.ts` (Atomic key-model lease & sweep order)
- `src/services/groqService.ts` (Groq Whisper STT rotation & `invalid_media_file` guard)
- `server/shared.ts` (Server-side Gemini fallback & single-key error classification)
- `server/routes/geminiRoutes.ts` (Translate endpoint & HTTP 503 status mapping)
- `src/hooks/useEpisodeOrchestrator.ts` (Verified Batch 1: 5s overlap, non-destructive subtitle/recap slots)
- `src/hooks/useWorkspacePersistence.ts` (Verified Batch 1: IndexedDB link/plan persistence & refresh resilience)

## 2. Locked System Architecture (Never Alter)
- **Model Roster SSOT:** Stage 3 Translation & Recap MUST stay `gemini-4-hydrogen -> gemini-3.8-flash`. Vision OCR MUST stay `gemini-3.6-flash -> gemini-3.5-flash-lite -> Groq qwen/qwen3.8-27b`. Groq STT MUST stay `whisper-large-v3 -> whisper-large-v3-turbo`. Never add `gemini-3.5-flash-lite` to Stage 3 translation.
- **Zero-Fee BYOK Pool:** Multi-key rotation (6 Gemini + 6 Groq keys) uses strict Option A (Model-First, Key-Sweep) with 35-line Stage 3 batches. Never reintroduce artificial 12s sleeps or double-layer client+server RPM waiting.
- **Data Persistence:** Never overwrite `subtitleData` when running `recapData` (and vice versa).

## 3. Plan-First & Minimal-Diff Discipline
- **Plan Before Editing:** Always present a concise Implementation Plan listing the exact files to modify and wait for user approval before editing code.
- **Surgical Minimal Diffs Only:** Touch ONLY the lines strictly required for the requested task. Do NOT reformat untouched code, do NOT rename existing props/functions, do NOT remove existing UI controls, and do NOT install new npm packages without asking first.
- **No Destructive Commands:** Never run `git reset --hard`, `git clean`, or delete user workspace files/media/checkpoints.

## 4. Cleanliness & Security
- **No Raw Keys in Logs:** Never log full API keys (use masked suffix `...xxxx` only).
- **No Leftover Debug Telemetry:** Never leave temporary debug `fetch(...)` calls (e.g., localhost ingest endpoints) or noisy `console.log` spam in committed code.

## 5. Mandatory Verification Gate (After Every Edit)
Before reporting completion:
1. Run `npx tsc --noEmit` and confirm **0 TypeScript errors**.
2. List every modified file explicitly and confirm **zero Protected Core Files** were touched.
3. Summarize the changes and manual verification steps concisely in **Burmese (Myanmar)**.