# ReviewForge — Từ đề tài đến bài báo Review quốc tế

Web app mã nguồn mở, chạy hoàn toàn trong trình duyệt. Bạn chỉ cần **tên đề tài** và **PDF bài gốc**, app sẽ:

1. **Phân tích đề tài**: đề xuất tiêu đề tiếng Anh, các khía cạnh, từ khóa và từ đồng nghĩa, truy vấn Boolean cho Scopus / WoS / Google Scholar / PubMed, tiêu chí chọn/loại, các chỉ số cần trích xuất và dàn ý.
2. **Tìm bài báo miễn phí** qua OpenAlex, Semantic Scholar, Crossref, Europe PMC, arXiv, CORE. Kết quả được **loại trùng** theo DOI/tiêu đề. App mở sẵn link tới ScienceDirect, IEEE, Springer, Wiley, ACS, RSC, MDPI, Lens, Consensus, Perplexity… Với **CSDL trả phí** (Scopus, WoS), bạn xuất file RIS/CSV/Plain text rồi **nhập** vào app.
3. **AI sàng lọc** tiêu đề và abstract (chấm điểm 0–10, include/maybe/exclude kèm lý do). Mở rộng danh sách bằng **snowballing** (bài trích dẫn tới và bài được trích dẫn) và tìm **PDF Open Access hợp pháp** (Unpaywall). App đếm số bài ở từng bước theo kiểu PRISMA.
4. **Đọc toàn văn PDF** bằng Claude, gồm cả bảng và hình. Mỗi bài được trích ra mục tiêu, phương pháp, kết quả chính, hạn chế, tóm tắt theo khía cạnh, và **các điểm dữ liệu thực nghiệm** (thực thể, thuộc tính, giá trị, đơn vị, điều kiện, **vị trí Table/Fig** để bạn đối chiếu).
5. **Bảng dữ liệu tổng hợp**: bảng pivot, biểu đồ scatter (ví dụ Rsh–T%, có thang log), xuất CSV/Excel (gồm cả evidence matrix). Bạn có thể thêm dữ liệu thực nghiệm của mình.
6. **Viết bài theo 4 giai đoạn / 11 prompt**: Tổng quan → Phân loại & so sánh → Phương pháp chế tạo → Hiệu suất & ổn định → Research gaps → Introduction → Phương pháp tổng quan → Discussion → Conclusion → Abstract & Highlights → Phản biện sơ bộ. Prompt nào cũng sửa được, và mỗi bước có ô để bạn ghi ý tưởng riêng.
7. **Xuất bản thảo**: chuyển `[P#]` sang kiểu trích dẫn IEEE, Vancouver hoặc APA, tạo danh mục tài liệu tham khảo, **kiểm tra trích dẫn và số liệu** (phát hiện bài không có trong thư viện, con số không khớp dữ liệu, chỗ còn `[CITATION NEEDED]`), rồi tải về .md, Word (.doc), BibTeX hoặc RIS (cho Zotero/EndNote). Bản thảo kèm sẵn đoạn khai báo dùng AI.

> Chống "bịa": Claude chỉ được trích dẫn bài có trong Thư viện. Mọi con số phải lấy từ bảng dữ liệu đã trích xuất, chỗ thiếu bằng chứng được đánh dấu `[CITATION NEEDED]`. **Bạn vẫn phải đọc lại và đối chiếu với bài gốc**, vì tác giả chịu trách nhiệm cuối cùng.

## Chạy trên máy (Windows, không cần cài gì)

Nhấp đúp file **`Chay ReviewForge.bat`**. Trình duyệt sẽ mở http://localhost:8765. Hoặc chạy lệnh:

```powershell
powershell -ExecutionPolicy Bypass -File serve.ps1
```

`serve.ps1` là máy chủ tĩnh, có thêm proxy nhỏ cho arXiv và Semantic Scholar (hai API này chặn gọi trực tiếp từ trình duyệt).

### Cần chuẩn bị
| Thứ | Ở đâu | Ghi chú |
|---|---|---|
| Claude API key | console.anthropic.com | Bắt buộc. Trả theo token, chi phí hiển thị góc phải trên. |
| Email | — | Dùng cho OpenAlex, Crossref (polite pool) và Unpaywall. |
| Semantic Scholar API key | semanticscholar.org/product/api | Miễn phí. Không có key thường bị lỗi 429. |
| OpenAlex / CORE key | openalex.org, core.ac.uk | Tùy chọn. |

### Chi phí ước tính (Claude Opus 5.5: $4 / $20 cho 1M token vào/ra)
- Trích xuất 1 bài PDF 10–15 trang: khoảng 20–40 nghìn token vào, tức **~$0.1–0.25/bài**. Chọn *Sonnet 5.5* cho việc hàng loạt để rẻ hơn khoảng 2 lần.
- Viết đủ 11 bước với 50 bài trong thư viện: **~$3–8**. Phần dữ liệu bài báo được prompt caching nên các bước sau rẻ hơn.

## Đưa lên GitHub
```powershell
git init
git add .
git commit -m "ReviewForge"
```
Tạo repo trên github.com rồi `git push`. Sau đó vào **Settings → Pages**, chọn branch `main` để có link dạng `https://<user>.github.io/<repo>/`. Trên GitHub Pages không có proxy, nên arXiv bị bỏ qua và Semantic Scholar cần API key. Mọi tính năng khác vẫn chạy được.
**Không commit API key.** Key chỉ nằm trong localStorage trình duyệt của từng người dùng.

## Kiến trúc
```
index.html   giao diện 8 tab
app.js       logic: tìm kiếm, import, sàng lọc, trích xuất PDF, dữ liệu, viết, xuất
prompts.js   system prompt và 11 prompt (sửa ở đây để đổi "giọng" mặc định)
sources.js   danh mục nguồn tìm bài, công cụ AI, repo GitHub
serve.ps1    máy chủ local và proxy CORS
```
Claude được gọi bằng SDK chính thức `@anthropic-ai/sdk` (nạp qua esm.sh), dùng streaming, structured outputs (JSON schema) cho từ khóa, sàng lọc và trích xuất, prompt caching cho phần dữ liệu bài báo, và server-side fallback khi gặp refusal.

Các dự án GitHub dùng để tham khảo thiết kế: PaperQA2 (Future-House/paper-qa), STORM (stanford-oval/storm), GPT Researcher, ASReview, OpenScholar. Danh sách đầy đủ có trong tab "Nguồn & Công cụ AI".

## Đạo đức xuất bản
- Elsevier, Springer Nature, Wiley, IEEE, ACS và MDPI cho phép dùng AI hỗ trợ nhưng **bắt buộc khai báo**. AI không được đứng tên tác giả.
- Kiểm tra lại từng trích dẫn và từng con số với bài gốc, chạy kiểm tra trùng lặp (iThenticate/Turnitin), và viết Discussion bằng tư duy của chính bạn.
- Chỉ dùng PDF có được hợp pháp (thư viện trường, Open Access, xin trực tiếp tác giả).
