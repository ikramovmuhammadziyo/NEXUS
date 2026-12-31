# NEXUS CLI

Bitta maqsadni vazifalarga bo'lib, ularni `claude`, `codex`, `agy`, `opencode`, `qwen`, `kimi` agentlariga parallel bajartiradigan lokal terminal dasturi. Har bir vazifa alohida git worktree'da ishlaydi; natija tekshirilgandan keyingina asosiy branch'ga qo'shiladi.

![Reja](docs/screenshots/plan.png)

## O'rnatish

Node.js 22.19+ va Git kerak, hamda kamida bitta agent CLI.

```bash
npm install
npm link          # `nexus` buyrug'i shu papkadan ishlaydi
# yoki alohida paket sifatida:
npm run pack && npm install -g ./nexus-cli-nexus-1.0.0.tgz
```

## Ishlatish

Commit'i bor va toza git repo ichida:

```bash
nexus                      # terminal oynasi (birinchi safar agentlarni qidiradi)
nexus goal "..."           # oynasiz bajarish (--yes, --no-merge, --json)
nexus doctor               # Git, agentlar va lokal serverni tekshirish
nexus status | logs <id> | usage | merge | retry
nexus attach               # fonda ishlayotgan swarm'ga qayta ulanish
```

Oynada `/` buyruqlar ro'yxatini ochadi: `/goal`, `/model`, `/settings`, `/agents`, `/status`, `/logs`, `/usage`, `/merge`, `/memory`, `/btw`, `/export`, `/mcp`, `/skills`, `/plugins`, `/autocompact`, `/mode`, `/detach`.

| | |
|---|---|
| ![Shell](docs/screenshots/shell.png) | ![Workerlar](docs/screenshots/status.png) |
| ![Ruxsat](docs/screenshots/permission.png) | ![Merge](docs/screenshots/merge.png) |

(Rasmlar haqiqiy dasturdan, lekin agentlar o'rnida sinov dasturlari bilan olingan.)

## Papkaga ishonch

`nexus` yangi loyihada birinchi marta ishga tushganda **"Do you trust this folder?"** deb so'raydi, `claude` va `codex`dagi kabi. "Yes" degunizcha u papkada agent, worktree yoki git hook ishga tushmaydi. Javob har bir loyiha uchun bir marta, `~/.local/share/nexus/trusted.json`ga yoziladi (o'sha qatorni o'chirsangiz, qayta so'raydi).

Skript yoki CI'da terminal bo'lmaydi: avval loyiha ichida `nexus trust` deb ishga tushiring. `memory`, `status`, `logs`, `usage` va `doctor` so'ramaydi.

## Umumiy memory

Har bir repo uchun bitta xotira: kim nima qilgani, qaysi fayllar o'zgargani.

- NEXUS ishga tushirgan agentlarga u har bir prompt ichida avtomatik beriladi.
- O'zingiz qo'lda ochgan agentlar ham ko'rishi uchun repoda bir marta:

```bash
nexus memory connect       # AGENTS.md va CLAUDE.md ga yo'riqnoma yozadi (commit qiling)
nexus memory               # o'qish
nexus memory add --as codex "nima qilindi, nima qoldi"
```

## Model va rollar

**`/model`** — har bir rol qaysi agent, qaysi model va qancha **effort** (o'ylash darajasi) bilan ishlashini tanlash. `↑/↓` rol, `←/→` Agent, Model yoki Effort, `Enter` ro'yxatni ochadi (yozib qidirsa bo'ladi), `S` shu model va effort'ni o'sha agentning hamma roliga qo'yadi. Model tanlagach, unda effort sozlamasi bo'lsa, darrov effort so'raladi. Tanlov darrov saqlanadi.

![/model](docs/screenshots/models.png)

Ro'yxatlar o'rnatilgan CLI'larning o'zidan olinadi, shuning uchun aniq versiyalar chiqadi (`claude-opus-5-6`, `claude-opus-5-5`, ...):

| CLI | Modellar | Effort |
|---|---|---|
| `claude` | Claude Code o'zi xabar qilgan ro'yxat (so'rov yuborilmaydi) | har model uchun o'zining darajalari; yo'q modelda `—` |
| `codex` | `codex debug models` | har model uchun o'zining darajalari |
| `opencode` | ishlab turgan xizmatining API'si | modelning "variant"lari; variant yo'q modelda `—`. Avval model tanlanadi |
| `agy` | `agy models` (login kerak) | `agy --effort` darajalari |
| `qwen`, `kimi` | sozlama fayllaridan | yo'q |

Ro'yxatda yo'q model ID'sini qo'lda yozsa ham bo'ladi. `config.json`da: `{ "cli": "claude", "model": "claude-opus-5-5", "effort": "high" }`.

**Yangi rol:** `/model` yoki `/settings`da eng pastdagi **`[+] Add Custom Role`** qatoriga tushib `Enter` bosing (yoki `A`). Savollar ketma-ket beriladi: nomi → agent → model (va effort) → o'zgartira oladigan papkalar (bo'sh bo'lsa hammasi) → vazifasi. Oxirgi javob planner'ga shu rol nima uchunligini aytadi. `/settings`da `Ctrl+S` bilan saqlanadi, `/model`da o'zi saqlanadi. O'zingiz qo'shgan rol `X` bilan o'chiriladi.

## Rejimlar (Shift+Tab)

| Rejim | Nima bo'ladi |
|---|---|
| `plan mode` (boshlang'ich) | Faqat planner ishlaydi. Reja chiqqach: **1** ishga tushirish (accept edits), **2** auto rejimda ishga tushirish, **3** rejani o'zgartirish: pastga nima o'zgarishi kerakligini yozib `Enter` bosasiz, planner qaytadan tuzadi. |
| `accept edits on` | Reja so'ramasdan ishga tushadi (tekshiruv ogohlantirish topsa, to'xtaydi). Buyruqlar uchun ruxsat baribir so'raladi. |
| `auto mode` | Reja so'ramasdan ishga tushadi, agentlar o'z amallarini o'zi tasdiqlaydi. |

`main`ga qo'shish (merge) har doim qo'lda. Rejada `←/→` vazifa tanlaydi, `E` tahrirlaydi, `M` agentni almashtiradi.

![Reja va tanlov](docs/screenshots/plan.png)

## Yon savol, hisobot, kontekst

- **`/btw savol`** — ish ketayotganda planner agentiga yon savol. U faqat o'qiydi, ishni to'xtatmaydi va umumiy memory'ga hech narsa yozmaydi.
- **`/export`** (yoki `nexus export [run-id]`) — qaysi agent nima qilgani: model, effort, vaqt, fayllar, qatorlar, tokenlar, limit almashinuvlari va memory. HTML va Markdown, ikkalasi `~/.local/share/nexus/exports/` da.
- **`/autocompact 200k`** (`off`, `auto`) — kontekst shu hajmga yetganda agent uni qisqartiradi. `claude` va `codex` bunga bo'ysunadi, `opencode` faqat `off`ga; `qwen`, `agy`, `kimi` o'z sozlamasida qoladi.

## Umumiy MCP, skill va plugin'lar

NEXUS agentlarning o'z sozlamalariga tegmaydi: ulashilgan narsa faqat o'sha ishga tushirish davomida beriladi.

- **`/mcp`** — hamma agentlardagi MCP serverlar. `Space` bosilgan server boshqa agentlarga ham beriladi, `A` yangi server qo'shadi, `X` o'zingiz qo'shganini o'chiradi. Kalitlarni faqat `env:O'ZGARUVCHI` ko'rinishida yozing. `agy` va `kimi` (ACP'siz) serverni qabul qila olmaydi; faqat o'qiydigan rollarga berilmaydi.
- **`/skills`** — hamma agentlarning skill'lari, kimda borligi bilan. `Tab` filtr, yozib qidiriladi, `Space` ulashadi. Ulashilgan skill unda yo'q agent uchun worktree'dagi `.nexus-skills/` papkasiga nusxalanadi (commit'ga tushmaydi) va prompt'da aytiladi.
- **`/plugins`** — `claude`, `codex`, `qwen` va `opencode`ga o'rnatilgan plugin'lar. `Space` bosilsa, unda yo'q agentlar plugin'ning **skill, buyruq, subagent va MCP serverlarini** ishlata oladi. Hook'lar, ChatGPT app'lari va `opencode`ning JavaScript plugin'lari faqat o'z agentida ishlaydi: boshqaga berib bo'lmaydi (ro'yxatda `·` bilan ko'rinadi). `agy` va `kimi` plugin'lari o'qilmaydi.

## Sozlash

`~/.config/nexus/config.json` yoki oynada `/settings`:

```json
{
  "planner": { "cli": "claude" },
  "roles": {
    "backend":  { "cli": "codex" },
    "frontend": { "cli": "opencode", "transport": "acp" },
    "tester":   { "cli": "claude", "model": "haiku" }
  },
  "cliLimits": { "claude": 2, "codex": 2 },
  "maxWorkers": 4,
  "testCommand": "npm test"
}
```

`transport: "acp"` bo'lsa, agent ruxsat so'raganda oynada `y / n / s / a` chiqadi (yarim soniya yozmay turganingizdan keyin qabul qilinadi). Merge uchun Enter ham shunday. Ma'lumotlar `~/.local/share/nexus/` da.

### Limit tugaganda boshqa agent o'rnini oladi

Masalan `backend` uchun `codex` tanlangan bo'lsa-yu limiti tugasa, yoqilgan va login qilingan agentlar ichidan limiti eng ko'p qolgani o'sha vazifani chala joyidan davom ettiradi. Ekranda `⇄ api: codex hit its limit — claude (model) took over` chiqadi, bu umumiy memory va `/export` hisobotiga ham yoziladi. Planner'ning limiti tugasa ham shunday. O'chirish: `"handover": false`.

Hech biri qolmasa, lokal modelga o'tish mumkin:

```bash
llama-server -m model.gguf --port 8080 -c 24576     # kontekst kamida ~16k bo'lsin
```

```json
{ "fallback": { "cli": "opencode", "autoApprove": true } }
```

Lokal model ishlayotgan `opencode` global skill va MCP serverlaringizni yuklamaydi: ular bilan bitta kichik vazifa 97 ming tokenlik so'rovga aylanardi.

### Worktree'ga kerakli fayllar

Worktree'da git e'tiborsiz qoldirgan fayllar bo'lmaydi. Ularni nusxalash yoki ulash mumkin (faqat `.gitignore` qilingan fayllar, commit'ga tushmaydi):

```json
{ "bootstrapCopy": [".env*"], "bootstrapLink": ["node_modules"] }
```

### Ruxsatdan tashqari o'zgarish

Agent o'z yo'llaridan tashqariga yozsa, vazifa karantinda qoladi. `/merge` ekranida `A` yoki `nexus approve <vazifa>` bilan tasdiqlaysiz; `main`ga faqat keyingi merge yozadi.

## Hali tekshirilmagan

`agy`ning haqiqiy ishi (Google login yoki `GEMINI_API_KEY` kerak), `qwen` va `kimi` bulut serverlari bilan, terminallarda miltillashni ko'z bilan tekshirish va Windows. Batafsil: [docs/spec-conformance.md](docs/spec-conformance.md) va [docs/implementation-plan.md](docs/implementation-plan.md).
