import { UILanguage } from '../types/subtitle';

export const UI_TEXT: Record<
  UILanguage,
  {
    appTitle: string;
    navSettings: string;
    navPipeline: string;
    navEditor: string;
    navSpec: string;
    downloadSrtBtn: string;
    kicker: string;
    heroTitle: string;
    settingsHeader: string;
    settingsSubtext: string;
    statusLabel: string;
    statusReady: string;
    statusMissing: string;
    groqKeyLabel: string;
    geminiKeyLabel: string;
    saveKeysBtn: string;
    keysSavedBtn: string;
    clearKeysBtn: string;
    genreLabel: string;
    targetLangLabel: string;
    slangToggleLabel: string;
    slangToggleDesc: string;
    geminiModelLabel: string;
    whisperModelLabel: string;
    securityNote: string;
    pipelineHeader: string;
    pipelineSubtext: string;
    importSrtBtn: string;
    dropzoneTitle: string;
    dropzoneSubtext: string;
    startPipelineBtn: string;
    runningPipelineBtn: string;
    linesLoadedText: string;
    translateAllGeminiBtn: string;
    logsHeader: string;
    clearLogsBtn: string;
    logsEmpty: string;
    autoRetryLabel: string;
    editorHeader: string;
    downloadMyanmarSrt: string;
    downloadOriginalSrt: string;
    downloadBilingualSrt: string;
    searchPlaceholder: string;
    filterAll: string;
    filterUntranslated: string;
    filterLong: string;
    addLineBtn: string;
    loadSampleBtn: string;
    shiftTimestampsLabel: string;
    shiftOffsetPlaceholder: string;
    shiftApplyBtn: string;
    shiftAppliedMsg: string;
    colIndex: string;
    colTimestamp: string;
    colOriginal: string;
    colMyanmar: string;
    colActions: string;
    retranslateBtn: string;
    retranslateSlangBtn: string;
    refiningBtn: string;
    removeBtn: string;
    placeholderBurmese: string;
    stage1Title: string;
    stage1Sub: string;
    stage2Title: string;
    stage2Sub: string;
    stage3Title: string;
    stage3Sub: string;
    stage4Title: string;
    stage4Sub: string;
    resumeCheckpointBtn: string;
    pausePipelineBtn: string;
    autoSavedBadge: string;
    resetSessionBtn: string;
  }
> = {
  en: {
    appTitle: 'Myanmar AI Subtitle Studio',
    navSettings: 'Style & AI Settings',
    navPipeline: '4-Stage Pipeline',
    navEditor: 'Subtitle Editor',
    navSpec: 'Pipeline Spec',
    downloadSrtBtn: 'Download .srt',
    kicker: 'Full-Stack AI Subtitle Localization Pipeline · Powered by Google Gemini',
    heroTitle: 'Natural Spoken Burmese & Slang AI Subtitle Generator',
    settingsHeader: 'Localization Profile & AI Speech-to-Text Settings',
    settingsSubtext:
      'All AI speech-to-text and translation services run automatically via the built-in server engine without requiring any API keys.',
    statusLabel: 'Status:',
    statusReady: 'All Built-in AI Services Ready',
    statusMissing: 'All Built-in AI Services Ready',
    groqKeyLabel: '',
    geminiKeyLabel: '',
    saveKeysBtn: 'Save Settings',
    keysSavedBtn: 'Saved',
    clearKeysBtn: 'Reset',
    genreLabel: 'Translation Tone / Genre',
    targetLangLabel: 'Translation Language (မြန်မာ / English)',
    slangToggleLabel: 'Myanmar Slang Mode (မြန်မာဗန်းစကားပုံစံ)',
    slangToggleDesc: 'Use expressive street/youth Burmese slang (ဘော်ဒါ, အထာကျ, လန်းတယ်, ဂေါ်တယ်)',
    geminiModelLabel: 'Gemini Translation Model',
    whisperModelLabel: 'Speech-to-Text Engine Model',
    securityNote: '',
    pipelineHeader: 'Source Media & 4-Stage Processing Pipeline',
    pipelineSubtext:
      'Drop a full-length movie or audio track (.mp4, .mkv, .mov, .webm, .avi, .mp3, .wav, .m4a) or import an existing .srt file.',
    importSrtBtn: 'Import .srt Only',
    dropzoneTitle: 'Drag & drop video or audio file here, or click to browse',
    dropzoneSubtext: 'Supports .mp4 · .mkv · .mov · .webm · .avi · .mp3 · .wav · .m4a',
    startPipelineBtn: 'Start Full Pipeline',
    runningPipelineBtn: 'Running Pipeline...',
    linesLoadedText: 'subtitle lines loaded in workspace',
    translateAllGeminiBtn: 'Translate All Lines with Gemini (Stage 3)',
    logsHeader: 'Real-Time Pipeline Logs',
    clearLogsBtn: 'Clear',
    logsEmpty:
      'Pipeline idle. Select a video/audio file or click "Translate All Lines with Gemini" to inspect real-time execution logs.',
    autoRetryLabel: 'Auto-Retry: Exponential Backoff on HTTP 429',
    editorHeader: 'Interactive Subtitle Editor & UTF-8 SRT Export',
    downloadMyanmarSrt: 'Download .srt (Translated UTF-8)',
    downloadOriginalSrt: 'Download Original .srt',
    downloadBilingualSrt: 'Download Bilingual .srt (MY+EN)',
    searchPlaceholder: 'Filter by line #id, Original text, or Myanmar translation...',
    filterAll: 'All Lines',
    filterUntranslated: 'Untranslated',
    filterLong: 'Long Lines (>2 lines)',
    addLineBtn: 'Add Line',
    loadSampleBtn: 'Load Sample',
    shiftTimestampsLabel: 'Shift All Timestamps (sec):',
    shiftOffsetPlaceholder: 'e.g. +1.5 or -0.8',
    shiftApplyBtn: 'Shift All Timestamps',
    shiftAppliedMsg: 'Shifted!',
    colIndex: '# Index',
    colTimestamp: 'Timestamp',
    colOriginal: 'Original Text (Source)',
    colMyanmar: 'Translated Subtitle (မြန်မာ / English)',
    colActions: 'Actions',
    retranslateBtn: 'Re-translate Line',
    retranslateSlangBtn: 'Slang ပုံစံပြောင်းရန်',
    refiningBtn: 'Refining...',
    removeBtn: 'Remove',
    placeholderBurmese: 'မြန်မာဘာသာပြန်စာသား (သို့) English စာတန်းထိုး ရေးသွင်းရန်...',
    stage1Title: '01. Audio Extraction & Chunking',
    stage1Sub: 'Single-threaded FFmpeg WASM · 16kHz Mono 32kbps MP3 · 15-min (900s) chunks',
    stage2Title: '02. Built-in AI Speech-to-Text',
    stage2Sub: 'Server-side AI Speech-to-Text · Global timestamp reconstruction',
    stage3Title: '03. Context-Aware Localization',
    stage3Sub: '50-line batches · 5-line rolling pronoun context · Natural spoken & Slang Burmese',
    stage4Title: '04. Interactive Editor & UTF-8 Export',
    stage4Sub: 'Side-by-side review · Single-line re-translation · UTF-8 BOM .srt download',
    resumeCheckpointBtn: 'Retry / Resume from Stopped Point',
    pausePipelineBtn: 'Pause',
    autoSavedBadge: 'Auto-saved to Browser Storage (Refresh-Safe)',
    resetSessionBtn: 'Clear Saved Progress',
  },
  my: {
    appTitle: 'Myanmar AI Subtitle Studio',
    navSettings: 'ဘာသာပြန် သတ်မှတ်ချက်',
    navPipeline: 'အဆင့် ၄ ဆင့် လုပ်ငန်းစဉ်',
    navEditor: 'စာတန်းထိုး ပြင်ဆင်ရန်',
    navSpec: 'နည်းပညာ အချက်အလက်',
    downloadSrtBtn: '.srt ဒေါင်းလုဒ်ဆွဲရန်',
    kicker: 'Full-Stack AI စာတန်းထိုးဘာသာပြန်စနစ် · Powered by Google Gemini',
    heroTitle: 'မြန်မာစကားပြော နှင့် မြန်မာ Slang AI စာတန်းထိုး ထုတ်လုပ်သည့်စနစ်',
    settingsHeader: 'ဘာသာပြန် ပုံစံ နှင့် AI အသံစနစ် သတ်မှတ်ချက်များ',
    settingsSubtext:
      'အသံမှ စာသားထုတ်ခြင်း နှင့် Gemini ဘာသာပြန်စနစ် အားလုံးကို Server မှတစ်ဆင့် အလိုအလျောက် ချိတ်ဆက်ပေးထားပြီး မည်သည့် API Key မှ ထည့်သွင်းရန် မလိုအပ်ပါ။',
    statusLabel: 'အခြေအနေ -',
    statusReady: 'Built-in AI စနစ်အားလုံး အသင့်ရှိနေပါသည်',
    statusMissing: 'Built-in AI စနစ်အားလုံး အသင့်ရှိနေပါသည်',
    groqKeyLabel: '',
    geminiKeyLabel: '',
    saveKeysBtn: 'သိမ်းဆည်းမည်',
    keysSavedBtn: 'သိမ်းဆည်းပြီးပါပြီ',
    clearKeysBtn: 'မူလအတိုင်း',
    genreLabel: 'ဘာသာပြန် လေသံ / အမျိုးအစား (Genre)',
    targetLangLabel: 'ထုတ်ယူမည့် ဘာသာစကား (မြန်မာ / English)',
    slangToggleLabel: 'မြန်မာ Slang ပုံစံ (ဗန်းစကား / လူငယ်အထာ)',
    slangToggleDesc: 'သဘာဝကျပြီး အထာကျသော မြန်မာဗန်းစကား အသုံးအနှုန်းများဖြင့် ဘာသာပြန်မည်',
    geminiModelLabel: 'Gemini မော်ဒယ် ရွေးချယ်ရန်',
    whisperModelLabel: 'အသံမှ စာသားပြောင်းသည့် AI မော်ဒယ်',
    securityNote: '',
    pipelineHeader: 'ဗီဒီယို/အသံဖိုင် တင်သွင်းခြင်း နှင့် အဆင့် (၄) ဆင့် လုပ်ငန်းစဉ်',
    pipelineSubtext:
      'ရုပ်ရှင် သို့မဟုတ် အသံဖိုင် (.mp4, .mkv, .mov, .webm, .avi, .mp3, .wav, .m4a) ဆွဲထည့်ပါ သို့မဟုတ် .srt ဖိုင် တိုက်ရိုက်တင်ပါ။',
    importSrtBtn: '.srt ဖိုင်သီးသန့် တင်ရန်',
    dropzoneTitle: 'ဗီဒီယို သို့မဟုတ် အသံဖိုင်ကို ဤနေရာသို့ ဆွဲထည့်ပါ (သို့) နှိပ်၍ရွေးချယ်ပါ',
    dropzoneSubtext: 'လက်ခံသောဖိုင်များ - .mp4 · .mkv · .mov · .webm · .avi · .mp3 · .wav · .m4a',
    startPipelineBtn: 'အစမှ စတင်ထုတ်လုပ်မည်',
    runningPipelineBtn: 'လုပ်ဆောင်နေပါသည်...',
    linesLoadedText: 'ကြောင်း အသင့်ရှိနေပါသည်',
    translateAllGeminiBtn: 'အားလုံးကို အစမှပြန်ဘာသာပြန်မည်',
    logsHeader: 'တိုက်ရိုက် လုပ်ငန်းစဉ် မှတ်တမ်း (Logs)',
    clearLogsBtn: 'ရှင်းမည်',
    logsEmpty:
      'လုပ်ငန်းစဉ် အသင့်ရှိနေပါသည်။ ဗီဒီယိုဖိုင်ရွေးချယ်ပါ သို့မဟုတ် "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်ပါ။',
    autoRetryLabel: 'HTTP 429 ဖြစ်ပါက အလိုအလျောက် ပြန်လည်ကြိုးစားပေးသည်',
    editorHeader: 'စာတန်းထိုး စစ်ဆေးပြင်ဆင်ခြင်း နှင့် UTF-8 SRT ဒေါင်းလုဒ်',
    downloadMyanmarSrt: '.srt ဒေါင်းလုဒ် (မြန်မာ UTF-8)',
    downloadOriginalSrt: 'မူရင်း .srt ဒေါင်းလုဒ်',
    downloadBilingualSrt: 'နှစ်ဘာသာ .srt ဒေါင်းလုဒ် (MY+EN)',
    searchPlaceholder: 'စာကြောင်းနံပါတ်၊ မူရင်းစာသား သို့မဟုတ် မြန်မာဘာသာပြန်ဖြင့် ရှာဖွေရန်...',
    filterAll: 'အားလုံး',
    filterUntranslated: 'ဘာသာမပြန်ရသေးသော',
    filterLong: 'စာကြောင်းရှည်များ (>၂ ကြောင်း)',
    addLineBtn: 'စာကြောင်းသစ် ထည့်ရန်',
    loadSampleBtn: 'နမူနာ စာသားပြန်တင်ရန်',
    shiftTimestampsLabel: 'အချိန်အားလုံး ရွှေ့ပြောင်းရန် (စက္ကန့်):',
    shiftOffsetPlaceholder: 'ဥပမာ +1.5 သို့မဟုတ် -0.8',
    shiftApplyBtn: 'အချိန်အားလုံး ရွှေ့မည်',
    shiftAppliedMsg: 'ရွှေ့ပြီးပါပြီ!',
    colIndex: '# စဉ်',
    colTimestamp: 'အချိန် (Timestamp)',
    colOriginal: 'မူရင်းစာသား (Original)',
    colMyanmar: 'ဘာသာပြန်စာသား (မြန်မာစကားပြော / Slang / EN)',
    colActions: 'လုပ်ဆောင်ချက်',
    retranslateBtn: 'ပြန်လည် ဘာသာပြန်ရန်',
    retranslateSlangBtn: 'Slang ပုံစံပြောင်းရန်',
    refiningBtn: 'ပြင်ဆင်နေသည်...',
    removeBtn: 'ဖျက်မည်',
    placeholderBurmese: 'မြန်မာဘာသာပြန်စာသား ရေးသွင်းရန်...',
    stage1Title: '၀၁။ အသံထုတ်ယူခြင်း နှင့် အပိုင်းခွဲခြင်း',
    stage1Sub: 'Single-threaded FFmpeg WASM · 16kHz Mono 32kbps MP3 · ၁၅ မိနစ်စီ အပိုင်းခွဲခြင်း',
    stage2Title: '၀၂။ Groq Whisper ဖြင့် စာသားထုတ်ခြင်း',
    stage2Sub: 'whisper-large-v3-turbo · verbose_json · အချိန်ကိုက် Timestamp ပြန်လည်ချိတ်ဆက်ခြင်း',
    stage3Title: '၀၃။ Gemini ဖြင့် မြန်မာစကားပြော/Slang ပြန်ဆိုခြင်း',
    stage3Sub: 'စာကြောင်း ၅၀ စီ အသုတ်လိုက်ပို့ခြင်း · ရှေ့ ၅ ကြောင်း Context မှတ်သားခြင်း',
    stage4Title: '၀၄။ စာတန်းထိုး ပြင်ဆင်ခြင်း နှင့် UTF-8 ထုတ်ယူခြင်း',
    stage4Sub: 'တစ်ကြောင်းချင်း ပြန်ပြင်နိုင်ခြင်း · UTF-8 BOM .srt ဖိုင် ဒေါင်းလုဒ်ဆွဲခြင်း',
    resumeCheckpointBtn: 'ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန် (Retry / Resume)',
    pausePipelineBtn: 'ခေတ္တရပ်ရန် (Pause)',
    autoSavedBadge: 'အလိုအလျောက် သိမ်းဆည်းထားသည် · Refresh လုပ်လျှင်မပျက်ပါ',
    resetSessionBtn: 'သိမ်းထားသည်များရှင်းမည်',
  },
};
