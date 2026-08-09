// 블로그 글 제목 매칭용 정규화.
// 티스토리는 제목의 특수문자를 HTML 엔티티(&mdash; &middot; 등)로 바꿔 내보내고,
// RSS에서는 이중 이스케이프(&amp;mdash;)로도 나온다. &amp;를 먼저 풀고
// 남은 엔티티를 제거한 뒤 문자·숫자만 남겨 비교한다.
export function normalizeTitleForMatch(value: string): string {
  let s = value;
  // &amp;amp;mdash; 같은 다중 이스케이프 해소
  while (/&amp;/i.test(s)) s = s.replace(/&amp;/gi, "&");
  return s
    .replace(/&#\d+;/g, " ")
    .replace(/&[a-zA-Z]+;/g, " ")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}
