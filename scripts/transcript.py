"""印出一支 YouTube 影片的字幕（純文字）。用法：python scripts/transcript.py <video_id>
離開碼：0 成功、3 字幕還沒好、1 其他錯誤"""
import sys
import truststore
truststore.inject_into_ssl()
from youtube_transcript_api import YouTubeTranscriptApi, NoTranscriptFound, TranscriptsDisabled

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")
try:
    t = YouTubeTranscriptApi().fetch(sys.argv[1], languages=["zh-TW", "zh-Hant", "zh"])
except (NoTranscriptFound, TranscriptsDisabled):
    sys.exit(3)
except Exception as e:
    print(type(e).__name__, " ".join(str(e).split())[:200], file=sys.stderr)
    sys.exit(1)
print("\n".join(x.text for x in t))
