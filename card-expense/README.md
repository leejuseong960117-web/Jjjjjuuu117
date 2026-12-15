# 정산품의서 (법인카드 자동 정산 PWA) v1.0

회사 지정 정산품의서 `Ver.20210319` 원본 양식을 그대로 사용해, 법인카드 영수증을 찍어 월별 정산품의서를 엑셀(.xlsx)·A4(PDF)로 만드는 개인용 앱입니다.

- 주소: <https://leejuseong960117-web.github.io/Jjjjjuuu117/card-expense/>
- 아이폰: Safari로 열고 **공유 → 홈 화면에 추가** 후 사용
- 모든 데이터(영수증 사진·지출 내역·카드 끝 4자리)는 **기기 안(IndexedDB·localStorage)** 에만 저장됩니다. 서버 전송·계정 없음.
- 영수증 글자인식(OCR)은 기기에서 실행되는 Tesseract.js(한국어+영어)로 처리하며, 엔진·언어 데이터(약 20MB)는 첫 사용 때 내려받아 캐시됩니다.
- 월 운영비 0원: 정적 파일만 GitHub Pages에서 제공하며 유료 API·서버·결제 수단을 쓰지 않습니다.

## 구성

| 경로 | 설명 |
| --- | --- |
| `index.html` | 앱 화면 |
| `print.html` | A4 인쇄용 페이지(새 창) |
| `js/template-data.js` | 원본 양식(개인정보·샘플값 제거) base64 |
| `js/print-template.js` | 원본 xlsx 서식에서 생성한 인쇄용 표 |
| `js/xlsx.js` | 원본 XML의 입력 셀만 바꿔 .xlsx 생성 (수식 유지) |
| `vendor/` | JSZip, Tesseract.js, 한국어/영어 학습데이터 |

## 양식 보존 방식

`.xlsx`는 원본 파일을 ZIP 수준에서 열어 `xl/worksheets/sheet1.xml`의 입력 셀(I1, I2, I3, E9, I9, E10, I10, A12, G13~G15, I13~I15, G21)만 교체합니다.
스타일·병합(54개)·테두리·글꼴·열 너비·행 높이·인쇄 설정·프린터 설정은 원본 그대로 남고, 합계 `G21`의 `=SUM(G12:H20)` 수식도 유지되며 `fullCalcOnLoad="1"`로 열자마자 재계산됩니다.
