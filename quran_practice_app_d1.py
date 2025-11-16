"""
Quran Recitation Practice App
A minimalistic Gradio interface for practicing Quran recitation with AI-powered feedback
"""
import os
os.environ["USE_TF"] = "0"
os.environ["USE_JAX"] = "0"
os.environ["TRANSFORMERS_NO_TF"] = "1"
os.environ["TRANSFORMERS_NO_FLAX"] = "1"
os.environ["HF_TOKEN"] = ""

import os
import time
import re
import tempfile
import numpy as np
import torch
import sounddevice as sd
import librosa
import soundfile as sf
from fastapi import FastAPI, UploadFile, File, Form
from fastapi.responses import JSONResponse, FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
import uvicorn
import requests
from urllib.parse import unquote
from transformers import WhisperProcessor, WhisperForConditionalGeneration
from difflib import SequenceMatcher
from huggingface_hub import login
from datetime import datetime
try:
    from pydub import AudioSegment
    PYDUB_AVAILABLE = True
except ImportError:
    PYDUB_AVAILABLE = False
from typing import Optional, Dict, Any
from io import BytesIO

# # Login to Hugging Face
# login(token=os.environ["HF_TOKEN"])

# ===========================
# Configuration
# ===========================
SAMPLE_RATE = 16000
SIMILARITY_THRESHOLD = 0.7  # 70% threshold
AUDIO_FILES_DIR = r"C:\Users\jo\Desktop\coding\quran plus accountant\audio_files_Hudhaify"
RECORDINGS_DIR = r"C:\Users\jo\Desktop\coding\quran plus accountant\user_recordings"
QURAN_TEXT_FILE = r"C:\Users\jo\Desktop\coding\quran plus accountant\Txt files\quran-simple-clean.txt"
QURAN_DISPLAY_FILE = r"C:\Users\jo\Desktop\coding\quran plus accountant\Txt files\quran-simple-min.txt"
MODEL_ID = "yousifgamalo/quran-s-finetuned"
EVERYAYAH_BASE = "https://everyayah.com/data"

RECITERS_FALLBACK = [
    "Hudhaify_32kbps",
    "Abdul_Basit_Mujawwad_128kbps",
    "Abdurrahmaan_As-Sudais_192kbps",
    "Maher_AlMuaiqly_64kbps",
    "Mishary_Alafasy_64kbps",
    "Saood_ash-Shuraym_128kbps",
    "Husary_128kbps",
]

# ===========================
# Global Variables
# ===========================
_silero_model = None
_silero_utils = None
_whisper_model = None
_whisper_processor = None
quran_text = {}
display_quran_text = {}
device = "cuda" if torch.cuda.is_available() else "cpu"

# ===========================
# Text Processing Functions
# ===========================
def remove_bismillah(text):
    """Remove bismillah from text for comparison"""
    bismillah_pattern = r'بسم\s*الله\s*الرحم[نٰ]\s*الرحيم'
    return re.sub(bismillah_pattern, '', text).strip()

def contains_bismillah(text):
    """Check if text contains bismillah"""
    bismillah_pattern = r'بسم\s*الله\s*الرحم[نٰ]\s*الرحيم'
    return bool(re.search(bismillah_pattern, text))

def calculate_similarity(reference, transcription):
    """Calculate similarity between reference and transcription"""
    ref = ' '.join(reference.split())
    trans = ' '.join(transcription.split())
    similarity = SequenceMatcher(None, ref, trans).ratio()
    return similarity

# ===========================
# Letter-level Word Matching (Feedback)
# ===========================
_ARABIC_DIACRITICS = re.compile(r'[\u064B-\u065F\u0670]')

def remove_tashkeel(text: str) -> str:
    """Remove Arabic diacritics (tashkeel)."""
    return _ARABIC_DIACRITICS.sub('', text or '')

def normalize_arabic(text: str) -> str:
    """Normalize Arabic text: remove tashkeel and extra spaces."""
    text = remove_tashkeel(text)
    text = ' '.join(text.split())
    return text.strip()

def calculate_letter_similarity(word1: str, word2: str) -> float:
    """Calculate simple letter-level similarity between two words (order-independent)."""
    if not word1 or not word2:
        return 0.0
    letters1 = list(word1)
    letters2 = list(word2)
    matches = 0
    letters2_copy = letters2.copy()
    for letter in letters1:
        if letter in letters2_copy:
            matches += 1
            letters2_copy.remove(letter)
    avg_length = (len(letters1) + len(letters2)) / 2.0
    return (matches / avg_length) if avg_length > 0 else 0.0

def word_level_feedback(predicted_text: str, reference_text: str, letter_threshold: float = 0.70):
    """
    Compare predicted text to reference at letter-level per word.
    Returns:
      matched_ref_words: set of reference words that were matched
      missed_ref_words: sorted list of reference words that were not matched
      match_details: list of {chunk_word, ref_word, similarity, accepted}
    """
    chunk_normalized = normalize_arabic(predicted_text)
    reference_normalized = normalize_arabic(reference_text)
    chunk_words = chunk_normalized.split()
    reference_words = reference_normalized.split()
    if not reference_words:
        return set(), [], []
    matched_ref_words = set()
    match_details = []
    for chunk_word in chunk_words:
        best_match = None
        best_similarity = 0.0
        for ref_word in reference_words:
            sim = calculate_letter_similarity(chunk_word, ref_word)
            if sim > best_similarity:
                best_similarity = sim
                best_match = ref_word
        accepted = best_similarity >= letter_threshold if chunk_word else False
        match_details.append({
            'chunk_word': chunk_word,
            'ref_word': best_match if best_match else '',
            'similarity': best_similarity,
            'accepted': accepted
        })
        if accepted and best_match:
            matched_ref_words.add(best_match)
    missed_ref_words = [w for w in reference_words if w not in matched_ref_words]
    return matched_ref_words, missed_ref_words, match_details

# ===========================
# Data Loading Functions
# ===========================
def load_quran_text():
    """Load Quran reference text for comparison"""
    text_dict = {}
    try:
        with open(QURAN_TEXT_FILE, 'r', encoding='utf-8') as f:
            for line in f:
                parts = line.strip().split('|')
                if len(parts) == 3:
                    surah = int(parts[0])
                    ayah = int(parts[1])
                    text = parts[2]
                    if surah not in text_dict:
                        text_dict[surah] = {}
                    text_dict[surah][ayah] = text
        print(f"✅ Loaded reference Quran text with {len(text_dict)} surahs")
    except Exception as e:
        print(f"❌ Error loading reference Quran text: {e}")
    return text_dict

def load_display_quran_text():
    """Load Quran text for display purposes"""
    text_dict = {}
    try:
        with open(QURAN_DISPLAY_FILE, 'r', encoding='utf-8') as f:
            for line in f:
                parts = line.strip().split('|')
                if len(parts) == 3:
                    surah = int(parts[0])
                    ayah = int(parts[1])
                    text = parts[2]
                    if surah not in text_dict:
                        text_dict[surah] = {}
                    text_dict[surah][ayah] = text
        print(f"✅ Loaded display Quran text with {len(text_dict)} surahs")
    except Exception as e:
        print(f"❌ Error loading display Quran text: {e}")
    return text_dict

# ===========================
# Model Loading Functions
# ===========================
def load_whisper_model():
    """Load Whisper model for transcription"""
    global _whisper_model, _whisper_processor
    if _whisper_model is None:
        print("🔄 Loading Whisper model...")
        _whisper_processor = WhisperProcessor.from_pretrained(MODEL_ID)
        _whisper_model = WhisperForConditionalGeneration.from_pretrained(MODEL_ID).to(device)
        _whisper_model.eval()
        print(f"✅ Whisper model loaded on {device}")
    return _whisper_model, _whisper_processor

def get_silero_vad():
    """Load Silero VAD model"""
    global _silero_model, _silero_utils
    if _silero_model is None:
        print("🔄 Loading Silero VAD...")
        _silero_model, _silero_utils = torch.hub.load(
            repo_or_dir='snakers4/silero-vad',
            model='silero_vad',
            force_reload=False,
            onnx=False
        )
        print("✅ Silero VAD loaded")
    return _silero_model, _silero_utils

# ===========================
# Audio Processing Functions
# ===========================
def record_with_vad_silence_detection(max_duration=30, sample_rate=16000):
    """
    NOTE: Server-side recording is not used in FastAPI web flow; retained for local testing.
    """
    model, utils = get_silero_vad()
    get_speech_timestamps = utils[0]
    
    audio_chunks = []
    speech_started = False
    speech_start_index = 0
    silence_duration = 0
    silence_threshold = 1.5
    chunk_duration = 0.5
    pre_speech_buffer_sec = 2.0
    
    print("🎤 Recording started - waiting for speech...")
    start_time = time.time()
    
    while (time.time() - start_time) < max_duration:
        chunk = sd.rec(int(chunk_duration * sample_rate), 
                      samplerate=sample_rate, 
                      channels=1, 
                      dtype='float32')
        sd.wait()
        chunk = chunk.flatten()
        audio_chunks.append(chunk)
        
        chunk_tensor = torch.from_numpy(chunk).float()
        speech_timestamps = get_speech_timestamps(
            chunk_tensor,
            model,
            sampling_rate=sample_rate,
            threshold=0.5,
            min_speech_duration_ms=250,
            max_speech_duration_s=float('inf'),
            min_silence_duration_ms=500,
            window_size_samples=1536,
            speech_pad_ms=70,
        )
        
        has_speech = len(speech_timestamps) > 0
        
        if has_speech:
            if not speech_started:
                print("🗣️ Speech detected - recording...")
                speech_started = True
                speech_start_index = len(audio_chunks) - 1
            silence_duration = 0
        elif speech_started:
            silence_duration += chunk_duration
            if silence_duration >= silence_threshold:
                print(f"⏸️ Silence detected after speech ({silence_duration:.1f}s) - stopping recording")
                break
        else:
            max_pre_chunks = int(pre_speech_buffer_sec / chunk_duration) + 1
            if len(audio_chunks) > max_pre_chunks:
                audio_chunks.pop(0)
    
    if not speech_started:
        print("⚠️ No speech detected within max duration")
        return None
    
    chunks_for_2sec = int(pre_speech_buffer_sec / chunk_duration)
    start_chunk_index = max(0, speech_start_index - chunks_for_2sec)
    
    if audio_chunks:
        full_audio = np.concatenate(audio_chunks[start_chunk_index:])
        print(f"✅ Recording complete - {len(full_audio)/sample_rate:.2f}s captured")
        return full_audio
    
    return None

def transcribe_audio(audio_array, sampling_rate):
    """Transcribe audio using Whisper model"""
    model, processor = load_whisper_model()
    
    input_features = processor(
        audio_array, 
        sampling_rate=sampling_rate, 
        return_tensors="pt"
    ).input_features.to(device)
    
    predicted_ids = model.generate(input_features)
    transcription = processor.batch_decode(predicted_ids, skip_special_tokens=True)[0]
    
    return transcription

def save_recorded_audio(audio_array, surah, ayah, sampling_rate=SAMPLE_RATE):
    """Save recorded audio file to structured directory: recordings_dir/surah_dir/ayah_uniqueID.mp3"""
    # Create recordings directory if it doesn't exist
    os.makedirs(RECORDINGS_DIR, exist_ok=True)
    
    # Create surah directory
    surah_dir = os.path.join(RECORDINGS_DIR, f"{surah:03d}")
    os.makedirs(surah_dir, exist_ok=True)
    
    # Generate unique ID using timestamp
    unique_id = datetime.now().strftime("%Y%m%d_%H%M%S_%f")[:-3]  # Include milliseconds
    filename = f"{ayah:03d}_{unique_id}.mp3"
    filepath = os.path.join(surah_dir, filename)
    
    try:
        # Save audio file as MP3
        if PYDUB_AVAILABLE:
            # Use pydub for MP3 support (requires ffmpeg)
            # Convert numpy array to AudioSegment
            # Normalize audio to int16 range
            audio_int16 = (audio_array * 32767).astype(np.int16)
            audio_segment = AudioSegment(
                audio_int16.tobytes(),
                frame_rate=sampling_rate,
                channels=1,
                sample_width=2  # 16-bit = 2 bytes
            )
            audio_segment.export(filepath, format="mp3")
        else:
            # Fallback: save as WAV if pydub not available
            # Note: soundfile doesn't support MP3 natively
            wav_filepath = filepath.replace('.mp3', '.wav')
            sf.write(wav_filepath, audio_array, sampling_rate)
            print(f"⚠️ pydub not available, saved as WAV: {wav_filepath}")
            print(f"💾 To save as MP3, install: pip install pydub")
            filepath = wav_filepath
        
        print(f"💾 Saved recording: {filepath}")
        return filepath
    except Exception as e:
        print(f"❌ Error saving recording: {e}")
        # Try fallback to WAV if MP3 fails
        try:
            wav_filepath = filepath.replace('.mp3', '.wav')
            sf.write(wav_filepath, audio_array, sampling_rate)
            print(f"💾 Saved as WAV fallback: {wav_filepath}")
            return wav_filepath
        except Exception as e2:
            print(f"❌ Error saving WAV fallback: {e2}")
            return None

# ===========================
# FastAPI App
# ===========================
app = FastAPI(title="Quran Practice API")

_BASE_DIR = os.path.dirname(os.path.abspath(__file__))
_WEB_DIR = os.path.join(_BASE_DIR, "web")
os.makedirs(_WEB_DIR, exist_ok=True)
_AUDIO_CACHE_DIR = os.path.join(_BASE_DIR, "audio_cache")
os.makedirs(_AUDIO_CACHE_DIR, exist_ok=True)

app.mount("/static", StaticFiles(directory=_WEB_DIR), name="static")

@app.get("/", response_class=HTMLResponse)
def index():
    index_path = os.path.join(_WEB_DIR, "index.html")
    if os.path.exists(index_path):
        with open(index_path, "r", encoding="utf-8") as f:
            return f.read()
    return HTMLResponse("<h1>Quran Practice</h1><p>Client not found.</p>", status_code=200)

@app.get("/api/health")
def health():
    return {"status": "ok"}

@app.get("/api/reciters")
def list_reciters():
    try:
        resp = requests.get(EVERYAYAH_BASE, timeout=10)
        resp.raise_for_status()
        # Parse simple directory listing: look for href links ending with '/'
        reciters = []
        for line in resp.text.splitlines():
            if 'href="' in line:
                try:
                    href_part = line.split('href="', 1)[1].split('"', 1)[0]
                    if href_part.endswith('/') and not href_part.startswith('?') and href_part not in ('../', './'):
                        # Keep only final path segment and URL-decode
                        segment = href_part.strip('/').split('/')[-1]
                        name = unquote(segment)
                        # Some entries aren't reciters; skip small names or dots
                        if name and ' ' not in name and not name.startswith('.'):
                            reciters.append(name)
                except Exception:
                    continue
        # Deduplicate and sort
        reciters = sorted(set(reciters))
        # If parsing failed, fall back
        if not reciters:
            reciters = RECITERS_FALLBACK
        return {"reciters": reciters}
    except Exception:
        return {"reciters": RECITERS_FALLBACK}

@app.get("/api/quran-text")
def get_quran_text(surah: int, ayah: int):
    try:
        reference_text = quran_text.get(surah, {}).get(ayah)
        display_text_local = display_quran_text.get(surah, {}).get(ayah, reference_text)
        if reference_text is None:
            return JSONResponse({"error": "Ayah not found"}, status_code=404)
        return {
            "surah": surah,
            "ayah": ayah,
            "reference_text": reference_text,
            "display_text": display_text_local
        }
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)

@app.get("/api/reference-audio")
def reference_audio(surah: int, ayah: int, reciter: str = "Hudhaify_32kbps"):
    audio_filename = f"{surah:03d}{ayah:03d}.mp3"

    # If using local dir (legacy), serve directly
    if reciter.lower() in ("local", "hudhaify_local"):
        audio_path = os.path.join(AUDIO_FILES_DIR, audio_filename)
        if not os.path.exists(audio_path):
            return JSONResponse({"error": "Audio file not found"}, status_code=404)
        return FileResponse(audio_path, media_type="audio/mpeg", filename=audio_filename)

    # Sanitize reciter (strip leading 'data/' if present and URL-decode)
    if reciter.startswith("data/"):
        reciter = reciter.split("/", 1)[1]
    reciter = unquote(reciter.strip("/"))

    # Cache path
    rec_cache = os.path.join(_AUDIO_CACHE_DIR, reciter)
    os.makedirs(rec_cache, exist_ok=True)
    cached_path = os.path.join(rec_cache, audio_filename)
    if os.path.exists(cached_path):
        return FileResponse(cached_path, media_type="audio/mpeg", filename=audio_filename)

    # Download from everyayah
    try:
        url = f"{EVERYAYAH_BASE}/{reciter}/{audio_filename}"
        r = requests.get(url, timeout=20)
        if r.status_code == 200 and r.content:
            with open(cached_path, "wb") as f:
                f.write(r.content)
            return FileResponse(cached_path, media_type="audio/mpeg", filename=audio_filename)
        return JSONResponse({"error": f"Remote audio not found {r.status_code}"}, status_code=404)
    except Exception as e:
        return JSONResponse({"error": f"Download error: {e}"}, status_code=500)

def _decode_upload_to_float32(upload: UploadFile, target_sr: int = SAMPLE_RATE) -> Optional[np.ndarray]:
    if not PYDUB_AVAILABLE:
        raise RuntimeError("pydub is required to decode uploaded audio (install pydub and ffmpeg).")
    data = upload.file.read()
    upload.file.seek(0)
    segment = AudioSegment.from_file(BytesIO(data))
    segment = segment.set_channels(1).set_frame_rate(target_sr)
    samples = np.array(segment.get_array_of_samples())
    # Normalize to [-1, 1] based on sample width
    max_val = float(1 << (8 * segment.sample_width - 1))
    audio_float32 = (samples.astype(np.float32) / max_val).clip(-1.0, 1.0)
    return audio_float32

@app.post("/api/transcribe")
async def api_transcribe(
    audio: UploadFile = File(...),
    surah: int = Form(...),
    ayah: int = Form(...),
    save: int = Form(1),
    threshold: float = Form(None)
):
    try:
        # Load reference/display text
        if surah not in quran_text or ayah not in quran_text[surah]:
            return JSONResponse({"error": "Ayah not found"}, status_code=404)
        reference_text = quran_text[surah][ayah]
        display_text_local = display_quran_text.get(surah, {}).get(ayah, reference_text)
        
        # Decode uploaded audio to mono 16k float32
        user_audio = _decode_upload_to_float32(audio, SAMPLE_RATE)
        if user_audio is None or user_audio.size == 0:
            return JSONResponse({"error": "Invalid audio"}, status_code=400)
        
        # Optionally save user audio
        saved_path = None
        if save:
            try:
                if PYDUB_AVAILABLE:
                    # Save MP3 using pydub
                    unique_id = datetime.now().strftime("%Y%m%d_%H%M%S_%f")[:-3]
                    surah_dir = os.path.join(RECORDINGS_DIR, f"{surah:03d}")
                    os.makedirs(surah_dir, exist_ok=True)
                    out_mp3 = os.path.join(surah_dir, f"{ayah:03d}_{unique_id}.mp3")
                    # Convert float32 back to int16 for export
                    audio_int16 = (user_audio * 32767.0).astype(np.int16)
                    seg = AudioSegment(
                        audio_int16.tobytes(),
                        frame_rate=SAMPLE_RATE,
                        channels=1,
                        sample_width=2
                    )
                    seg.export(out_mp3, format="mp3")
                    saved_path = out_mp3
                else:
                    # Fallback WAV
                    saved_path = save_recorded_audio(user_audio, surah, ayah, SAMPLE_RATE)
            except Exception as se:
                print(f"Save error: {se}")
        
        # Transcribe and score
        transcription = transcribe_audio(user_audio, SAMPLE_RATE)
        similarity = calculate_similarity(reference_text, transcription)
        
        base_threshold = float(threshold) if threshold is not None else float(SIMILARITY_THRESHOLD)
        effective_threshold = base_threshold
        bismillah_optional = False
        if ayah == 1 and contains_bismillah(reference_text):
            ref_without = remove_bismillah(reference_text)
            trans_without = remove_bismillah(transcription)
            sim_without = calculate_similarity(ref_without, trans_without)
            if sim_without > similarity:
                similarity = sim_without
                effective_threshold = base_threshold * 0.85
                bismillah_optional = True
        
        # Word-level feedback (letter-based). If bismillah optional, exclude it from reference for feedback too.
        ref_for_feedback = remove_bismillah(reference_text) if bismillah_optional else reference_text
        matched_ref_words, missed_ref_words, match_details = word_level_feedback(
            predicted_text=transcription,
            reference_text=ref_for_feedback,
            letter_threshold=0.70
        )
        
        passed = float(similarity) >= float(effective_threshold)
        
        return {
            "surah": surah,
            "ayah": ayah,
            "display_text": display_text_local,
            "transcription": transcription,
            "similarity": similarity,
            "threshold": effective_threshold,
            "passed": passed,
            "bismillah_optional": bismillah_optional,
            "saved_path": saved_path,
            "missed_words": missed_ref_words,
            "word_feedback": match_details
        }
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)

# ===========================
# Main Entry Point
# ===========================
if __name__ == "__main__":
    print("=" * 80)
    print("🕌 Quran Recitation Practice App (FastAPI)")
    print("=" * 80)
    
    # Load data
    print("\n📚 Loading Quran texts...")
    quran_text = load_quran_text()
    display_quran_text = load_display_quran_text()
    
    # Pre-load models
    print("\n🤖 Loading AI models...")
    load_whisper_model()
    # Silero VAD not required for web mic flow; keep available for local tests if needed
    
    print("\n✅ All systems ready!")
    print("🚀 Starting FastAPI server at http://127.0.0.1:8000\n")
    
    # Ensure web client exists
    index_path = os.path.join(_WEB_DIR, "index.html")
    if not os.path.exists(index_path):
        with open(index_path, "w", encoding="utf-8") as f:
            f.write("""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Interactive Quran Listening and Recitation Practice</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial; margin: 20px; }
    .card { background: #fff; border-radius: 12px; padding: 16px; box-shadow: 0 6px 20px rgba(0,0,0,0.08); margin-bottom: 16px; }
    .row { display: flex; gap: 12px; flex-wrap: wrap; }
    .row > * { flex: 1 1 160px; }
    label { display:block; font-weight:600; margin-bottom:6px; }
    input { width: 100%; padding: 8px 10px; border:1px solid #e2e8f0; border-radius:8px; }
    button { padding: 10px 16px; border: 0; border-radius: 10px; background: #6366f1; color: white; cursor: pointer; font-weight: 700; }
    button.secondary { background: #ef4444; }
    .status { line-height: 1.6; }
    .pass { color: #047857; font-weight: 800; }
    .fail { color: #991b1b; font-weight: 800; }
  </style>
</head>
<body>
  <h2>🕌 Interactive Quran Listening and Recitation Practice</h2>
  <div class="card">
    <div class="row">
      <div><label>Surah</label><input id="surah" type="number" min="1" max="114" value="1"></div>
      <div><label>Start Ayah</label><input id="startAyah" type="number" min="1" value="1"></div>
      <div><label>End Ayah (0=last)</label><input id="endAyah" type="number" min="0" value="0"></div>
      <div><label>Max Attempts</label><input id="maxAttempts" type="number" min="1" max="10" value="3"></div>
    </div>
    <div style="margin-top:12px">
      <button id="startBtn">Start Practice</button>
      <button id="stopBtn" class="secondary" style="display:none">Stop</button>
    </div>
  </div>
  <div class="card status" id="status">Idle.</div>
  <script src="/static/main.js"></script>
</body>
</html>""")
    main_js_path = os.path.join(_WEB_DIR, "main.js")
    if not os.path.exists(main_js_path):
        with open(main_js_path, "w", encoding="utf-8") as f:
            f.write("""(function() {
const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const startBtn = $("startBtn");
const stopBtn = $("stopBtn");

let stopRequested = false;
let mediaStream = null;
let audioContext = null;

function setStatus(html) { statusEl.innerHTML = html; }

async function ensureMic() {
  if (!mediaStream) {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }
  if (!audioContext) {
    audioContext = new AudioContext();
  }
  return { mediaStream, audioContext };
}

async function playReference(url) {
  return new Promise((resolve, reject) => {
    const audio = new Audio(url);
    audio.playsInline = true;
    audio.onended = resolve;
    audio.onerror = reject;
    audio.play().catch(reject);
  });
}

function createSilenceDetector(stream, ctx) {
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  function hasSpeech() {
    analyser.getByteTimeDomainData(data);
    // Simple RMS threshold
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128.0;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / data.length);
    return rms > 0.02; // adjust if needed
  }
  return { hasSpeech };
}

async function recordUntilSilence(maxMs = 30000, silenceMs = 1500) {
  const { mediaStream, audioContext } = await ensureMic();
  const detector = createSilenceDetector(mediaStream, audioContext);
  const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
  const recorder = new MediaRecorder(mediaStream, { mimeType });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };

  let startedAt = performance.now();
  let lastSpeechAt = performance.now();
  recorder.start();

  await new Promise((resolve) => {
    function loop() {
      if (stopRequested) { recorder.stop(); return resolve(); }
      const now = performance.now();
      if (detector.hasSpeech()) lastSpeechAt = now;
      const silentFor = now - lastSpeechAt;
      const elapsed = now - startedAt;
      if (silentFor >= silenceMs || elapsed >= maxMs) {
        recorder.stop();
        resolve();
      } else {
        requestAnimationFrame(loop);
      }
    }
    loop();
  });

  await new Promise((r) => recorder.onstop = r);
  return new Blob(chunks, { type: mimeType });
}

async function practice() {
  stopRequested = false;
  startBtn.style.display = "none";
  stopBtn.style.display = "inline-block";
  const surah = parseInt($("surah").value, 10);
  let startAyah = parseInt($("startAyah").value, 10);
  let endAyah = parseInt($("endAyah").value, 10);
  const maxAttempts = parseInt($("maxAttempts").value, 10);

  // Resolve end ayah if 0 by probing forward until not found; fallback to 10
  if (endAyah === 0) {
    let probe = startAyah;
    while (probe < startAyah + 50) { // basic cap
      const res = await fetch(`/api/quran-text?surah=${surah}&ayah=${probe}`);
      if (res.status !== 200) break;
      probe += 1;
    }
    endAyah = probe - 1;
  }

  for (let ayah = startAyah; ayah <= endAyah; ayah++) {
    if (stopRequested) break;
    let attempt = 1;
    let passed = false;

    while (!passed && attempt <= maxAttempts) {
      if (stopRequested) break;
      const infoRes = await fetch(`/api/quran-text?surah=${surah}&ayah=${ayah}`);
      if (infoRes.status !== 200) { setStatus("❌ Ayah not found"); break; }
      const info = await infoRes.json();

      setStatus(`
        <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
        <div style="margin-top:8px">${info.display_text || ""}</div>
        <div style="margin-top:12px">🔊 LISTEN: Playing reference audio...</div>
      `);
      try {
        await playReference(`/api/reference-audio?surah=${surah}&ayah=${ayah}`);
      } catch {
        setStatus("❌ Reference audio not found or failed to play");
        break;
      }

      setStatus(`
        <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
        <div style="margin-top:8px">${info.display_text || ""}</div>
        <div style="margin-top:12px">🎤 RECORD: Speak now... auto-stops after silence.</div>
      `);
      const recBlob = await recordUntilSilence();
      if (stopRequested) break;

      setStatus(`
        <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
        <div style="margin-top:8px">${info.display_text || ""}</div>
        <div style="margin-top:12px">🔄 PROCESSING: Analyzing your recitation...</div>
      `);
      const form = new FormData();
      form.append("audio", recBlob, "rec.webm");
      form.append("surah", String(surah));
      form.append("ayah", String(ayah));
      form.append("save", "1");

      const trRes = await fetch("/api/transcribe", { method: "POST", body: form });
      if (trRes.status !== 200) {
        const err = await trRes.json().catch(() => ({}));
        setStatus("❌ Error: " + (err.error || trRes.status));
        break;
      }
      const data = await trRes.json();
      passed = !!data.passed;
      const pct = (data.similarity * 100).toFixed(1);
      setStatus(`
        <div><strong>📖 Surah ${surah}, Ayah ${ayah}</strong> — Attempt ${attempt}/${maxAttempts}</div>
        <div style="margin-top:8px"><em>Reference</em>: ${data.display_text || ""}</div>
        <div style="margin-top:8px"><em>Your recitation</em>: ${data.transcription || ""}</div>
        <div style="margin-top:12px" class="${passed ? "pass" : "fail"}">
          ${passed ? "✅" : "❌"} Similarity: ${pct}% ${data.bismillah_optional ? "(bismillah optional)" : ""}
        </div>
      `);
      await new Promise((r) => setTimeout(r, 1200));
      if (!passed) attempt += 1;
    }
    if (stopRequested) break;
  }

  if (!stopRequested) setStatus("🎉 Range completed!");
  startBtn.style.display = "inline-block";
  stopBtn.style.display = "none";
}

startBtn.addEventListener("click", async () => {
  stopRequested = false;
  try {
    await ensureMic(); // unlock mic and audio on first gesture
    practice();
  } catch (e) {
    setStatus("❌ Could not access microphone: " + e);
  }
});
stopBtn.addEventListener("click", () => { stopRequested = true; });
})();""")
    
    uvicorn.run(app, host="127.0.0.1", port=8000, reload=False)

