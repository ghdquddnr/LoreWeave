// 열린 화의 제목(frontmatter title) 바꾸기: 버튼을 누르면 그 자리에서 입력란이 열린다. 저장은 부모가 한다.
import { useRef, useState } from 'react';

interface Props {
  title: string;
  disabled: boolean;
  /** 저장했으면 true. false면 입력란과 입력한 글을 그대로 둔다 (이유는 부모가 상태줄에 알린다) */
  onSave(title: string): Promise<boolean>;
}

export function ChapterTitleEditor({ title, disabled, onSave }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  // IME 조합을 확정·취소하는 Enter/Escape는 저장·닫기가 아니다 (SearchPanel과 같은 보호)
  const composing = useRef(false);
  const composingKey = useRef(false);
  const composingPress = useRef<string | null>(null);
  const close = () => {
    setDraft(null);
    requestAnimationFrame(() => {
      if (!document.activeElement || document.activeElement === document.body) opener.current?.focus();
    });
  };

  if (draft === null)
    return (
      <button ref={opener} type="button" className="link" disabled={disabled} onClick={() => setDraft(title)}>
        제목 바꾸기
      </button>
    );
  return (
    <form
      className="title-edit"
      onSubmit={(e) => {
        e.preventDefault();
        if (composing.current || composingKey.current) {
          composingKey.current = false;
          return;
        }
        if (disabled) return;
        void onSave(draft).then((saved) => saved && close());
      }}
    >
      <input
        aria-label="화 제목"
        autoFocus
        value={draft}
        readOnly={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => (composing.current = false)}
        onKeyUp={(e) => {
          if (composingPress.current === e.code) composingPress.current = null;
        }}
        onBlur={() => (composingPress.current = null)}
        onKeyDown={(e) => {
          const imeKey = e.nativeEvent.isComposing || e.keyCode === 229;
          if (imeKey) composingPress.current = e.code;
          composingKey.current = imeKey || (composingPress.current !== null && composingPress.current === e.code);
          if (e.key === 'Escape' && !composing.current && !composingKey.current) {
            e.preventDefault();
            close();
          }
        }}
      />
      <button type="submit" disabled={disabled}>
        저장
      </button>
      <button type="button" onClick={close}>
        취소
      </button>
    </form>
  );
}
