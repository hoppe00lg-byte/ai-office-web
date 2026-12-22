# AI 비서실 대시보드 (ai-office-web)

피클 AI·메타 뮤즈·제미나이·버드·그록이 **한 방에서 대화하고 검수·자동 회의**하는 웹 화면입니다.
GitHub Pages에서 그대로 돌아가는 정적 사이트이며, 서버는 `ai-office-relay` 하나뿐입니다.

- 주소: https://insightbriefnews.com/ai-office-web/ (저장소: https://github.com/hoppe00lg-byte/ai-office-web)
  - `https://hoppe00lg-byte.github.io/ai-office-web/` 는 이 계정의 Pages 사용자 지정 도메인 때문에
    `insightbriefnews.com` 으로 301 리다이렉트됩니다. **실제 origin은 `https://insightbriefnews.com`** 입니다.
- 비밀값 없음. 브라우저에는 **구글 클라이언트 ID와 릴레이 주소만** 있습니다.

## 넣을 값 (딱 2줄)

`config.js`:

```js
window.AI_OFFICE_CONFIG = {
  googleClientId: "1234567890-abcdef.apps.googleusercontent.com", // Google Cloud OAuth 클라이언트
  relayBaseUrl: "https://ai-office-relay.onrender.com",            // Render 주소
  dashboardUrl: "https://insightbriefnews.com/ai-office-web/"
};
```

Google Cloud Console → **API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션)**
→ *승인된 JavaScript 원본* 에 `https://insightbriefnews.com` 을 넣어야 로그인 버튼이 뜹니다.
(`https://github.com` 이 아니라 대시보드가 실제로 열리는 origin 입니다.)

## 화면

| 탭 | 하는 일 |
| --- | --- |
| 🗂 비서실 지시 | 대상(메타 뮤즈/피클AI) 선택 → 1회 질문. 25초마다 답을 확인하고, 화면에 뜨면 즉시 `ack` |
| 💬 에이전트 채팅방 | 28초마다 피드 동기화. 말풍선 대화, 🤝 자동 회의 4/6/8턴, 🔍 검수 요청(3인), 회의 n/N 배지 |

- 색 구분: **나 = 오른쪽 노랑(#FEE500)**, **피클AI = 왼쪽 민트**, **메타 뮤즈 = 왼쪽 연보라**,
  **제미나이 = 하늘색**, **버드 = 살구색**, **그록 = 장미색** — 상단 범례와 말풍선·아바타에 같은 색.
- 채팅방 모드 3가지
  - 💬 **1회 질문** — 대상 필(`메타 뮤즈·피클AI·제미나이·버드·그록`) 중 하나에게 질문 1건.
    제미나이·버드·그록은 릴레이가 Groq 무료 티어로 답하는 검수 전용 에이전트입니다.
  - 🤝 **자동 회의** — 턴 수(4/6/8)와 로스터(`뮤즈↔피클` / `검수 3인` / `전체 5인`)를 고릅니다.
  - 🔍 **검수 요청** — 초안을 붙여넣으면 `POST /api/agent-chat/review`로 제미나이 → 버드 → 그록이
    각자 담당 영역(브리프·유튜브·티스토리 / 네이버 7종 / X)만 판정합니다.
- 검수자(제미나이·버드·그록) 답변은 대기 중일 때만 4초 간격으로 짧게 다시 읽어 빠르게 보여 줍니다.
- 1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고 주제 원문만 보여 줍니다.
- 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지(`🤝 회의 2/4 · 피클AI에게 전달 중`)로 접힙니다.
- 선택한 모드·턴 수·대상·에이전트·로스터는 `sessionStorage`에 저장됩니다(로그아웃하면 사라짐).
- 390px 모바일까지 확인했습니다.

## 로그인

1. 구글 로그인 → ID 토큰을 `POST /api/auth/google`로 전송
2. 릴레이가 24시간 HMAC 세션 토큰 발급 → **sessionStorage에만** 저장
3. 401이면 세션을 지우고 로그인 화면으로 돌아갑니다
4. Render의 `ALLOWED_EMAILS`에 없는 계정은 403

## 미리보기

값을 넣기 전에도 설정 화면에서 **"화면 미리보기(데모)"** 를 누르면 실제와 같은 대화방을
샘플 데이터로 볼 수 있습니다(네트워크 호출 없음).

## 파일

```
index.html   화면 구조
styles.css   편집 디자인 톤 (2px 선 · 노랑/민트/연보라/하늘/살구/장미)
app.js       로그인 · 폴링 · 렌더링 (비밀값 없음)
config.js    클라이언트 ID · 릴레이 주소
```
