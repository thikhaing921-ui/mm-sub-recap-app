import { AppSettings, TranslationGenre } from '../types/subtitle';

export type TranslationStylePresetId = 'natural' | 'slang' | 'anime' | 'documentary';

export interface TranslationStylePreset {
  id: TranslationStylePresetId;
  genre: TranslationGenre;
  slangMode: boolean;
  labelMy: string;
  labelEn: string;
  descMy: string;
  descEn: string;
}

export const TRANSLATION_STYLE_PRESETS: TranslationStylePreset[] = [
  {
    id: 'natural',
    genre: 'Movie / Drama (Natural Spoken)',
    slangMode: false,
    labelMy: 'သဘာဝ မြန်မာစကားပြော',
    labelEn: 'Natural Spoken MY',
    descMy: 'ရုပ်ရှင် / ဒရာမာ စကားပြောအချောမွေ့ဆုံး',
    descEn: 'Smooth movie & drama dialogue',
  },
  {
    id: 'slang',
    genre: 'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)',
    slangMode: true,
    labelMy: 'မြန်မာ Slang',
    labelEn: 'Myanmar Slang',
    descMy: 'လူငယ် / ဗန်းစကား အသွက်ပုံစံ',
    descEn: 'Punchy youth & street slang',
  },
  {
    id: 'anime',
    genre: 'Anime / Donghua',
    slangMode: false,
    labelMy: 'Anime / Donghua',
    labelEn: 'Anime / Donghua',
    descMy: 'သိုင်း / ဇာတ်ကောင်နာမ်စား အတိအကျ',
    descEn: 'Cultivation & character pronouns',
  },
  {
    id: 'documentary',
    genre: 'Documentary / Formal',
    slangMode: false,
    labelMy: 'မှတ်တမ်း / တရားဝင်',
    labelEn: 'Documentary / Formal',
    descMy: 'ရှင်းလင်းတိကျသော မှတ်တမ်းအသုံး',
    descEn: 'Clear formal narration tone',
  },
];

export const SLANG_GENRE: TranslationGenre =
  'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)';

export function resolveTranslationStylePreset(
  settings: Pick<AppSettings, 'genre' | 'slangMode'>
): TranslationStylePresetId {
  if (settings.slangMode || settings.genre === SLANG_GENRE) {
    return 'slang';
  }
  if (settings.genre === 'Anime / Donghua') {
    return 'anime';
  }
  if (settings.genre === 'Documentary / Formal') {
    return 'documentary';
  }
  return 'natural';
}

export function applyTranslationStylePreset(
  settings: AppSettings,
  presetId: TranslationStylePresetId
): AppSettings {
  const preset =
    TRANSLATION_STYLE_PRESETS.find((p) => p.id === presetId) ??
    TRANSLATION_STYLE_PRESETS[0];
  return {
    ...settings,
    genre: preset.genre,
    slangMode: preset.slangMode,
  };
}

export function getTotalConfiguredApiKeys(settings: AppSettings): {
  geminiCount: number;
  groqCount: number;
  githubCount: number;
  totalCount: number;
  hasPrimaryKey: boolean;
} {
  const geminiSet = new Set([
    ...(settings.geminiApiKey?.trim() ? [settings.geminiApiKey.trim()] : []),
    ...(settings.geminiApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
  ]);
  const groqSet = new Set([
    ...(settings.groqApiKey?.trim() ? [settings.groqApiKey.trim()] : []),
    ...(settings.groqApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
  ]);
  const githubSet = new Set([
    ...(settings.githubApiKey?.trim() ? [settings.githubApiKey.trim()] : []),
    ...(settings.githubApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
  ]);

  const geminiCount = geminiSet.size;
  const groqCount = groqSet.size;
  const githubCount = githubSet.size;

  return {
    geminiCount,
    groqCount,
    githubCount,
    totalCount: geminiCount + groqCount + githubCount,
    hasPrimaryKey: geminiCount > 0 || groqCount > 0,
  };
}
