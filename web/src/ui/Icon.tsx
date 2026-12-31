// Line icons standing in for the iPhone's symbols, same names in camel case.

const PATHS = {
  check: 'M5 12.5l4.5 4.5L19 7.5',
  checkCircle: 'M12 3a9 9 0 100 18 9 9 0 000-18M8 12.3l2.8 2.8L16.2 9.5',
  circle: 'M12 3a9 9 0 100 18 9 9 0 000-18',
  seal: 'M12 2.8l2.6 1.9 3.2 0 1 3.1 2.6 1.9-1 3.1 1 3.1-2.6 1.9-1 3.1-3.2 0L12 21.8l-2.6-1.9-3.2 0-1-3.1-2.6-1.9 1-3.1-1-3.1 2.6-1.9 1-3.1 3.2 0zM8.3 12.3l2.6 2.6 4.8-5.2',
  square: 'M6 4h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2',
  checkSquare: 'M6 4h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2M8 12.3l2.8 2.8L16.2 9.5',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3',
  sun: 'M12 8a4 4 0 100 8 4 4 0 000-8M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  share: 'M12 15V3M8 6.5L12 3l4 3.5M6 11H5v10h14V11h-1',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  plusCircle: 'M12 3a9 9 0 100 18 9 9 0 000-18M12 8v8M8 12h8',
  minusCircle: 'M12 3a9 9 0 100 18 9 9 0 000-18M8 12h8',
  people: 'M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M16 4.5a3.3 3.3 0 010 6.3M18 14.5c2.2.8 3.5 2.8 3.5 5.5',
  person: 'M12 11.5a4 4 0 100-8 4 4 0 000 8M4.5 20.5c0-4 3.3-6.5 7.5-6.5s7.5 2.5 7.5 6.5',
  close: 'M6 6l12 12M18 6L6 18',
  pencil: 'M4 20l1-4L16.5 4.5l3 3L8 19zM14.5 6.5l3 3',
  warning: 'M12 3.5L2.5 20h19zM12 10v4.5M12 17.2v.3',
  more: 'M12 3a9 9 0 100 18 9 9 0 000-18M8 12h.01M12 12h.01M16 12h.01',
  chevron: 'M9 5l7 7-7 7',
  back: 'M15 5l-7 7 7 7',
  briefcase: 'M4 8h16v11H4zM9 8V5h6v3M4 13h16',
  table: 'M4 5h16v14H4zM4 10h16M4 14.5h16M10 5v14',
  run: 'M15 4.5h.01M6 10.5L9.5 7l4 1.8-3 5 3.5 2.7-1 5M13.5 8.8l1.8 3 3.2.7M10.5 13.8L8.5 17H5',
  camera: 'M4 8h3l1.6-2.5h6.8L17 8h3v11H4zM12 10a3.2 3.2 0 100 6.4 3.2 3.2 0 000-6.4',
  photo: 'M4 5h16v14H4zM4 16l5-5 4 4 2.5-2.5L20 17M15.5 9.5h.01',
  gear: 'M12 8.7a3.3 3.3 0 100 6.6 3.3 3.3 0 000-6.6M10.2 2.8h3.6l.5 2.6 1.9.8 2.2-1.5 2.5 2.5-1.5 2.2.8 1.9 2.6.5v3.6l-2.6.5-.8 1.9 1.5 2.2-2.5 2.5-2.2-1.5-1.9.8-.5 2.6h-3.6l-.5-2.6-1.9-.8-2.2 1.5-2.5-2.5 1.5-2.2-.8-1.9-2.6-.5v-3.6l2.6-.5.8-1.9L3.3 7.2 5.8 4.7l2.2 1.5 1.9-.8z',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  doc: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  history: 'M4 12a8 8 0 108-8 8.5 8.5 0 00-6 2.5L4 8M4 3.5V8h4.5M12 8v4.5l3 2',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  shield: 'M12 3l7.5 3v5.5c0 4.5-3 7.8-7.5 9.5-4.5-1.700-7.5-5-7.5-9.5V6zM8.5 12l2.5 2.5 4.5-5',
  drop: 'M12 3c3.5 4.300 6 7.5 6 11a6 6 0 01-12 0c0-3.5 2.5-6.7 6-11',
  book: 'M12 6c-2-1.5-4.5-2-8-2v14c3.5 0 6 .5 8 2 2-1.5 4.5-2 8-2V4c-3.5 0-6 .5-8 2zM12 6v14',
  link: 'M10 14a4 4 0 005.7 0l3-3A4 4 0 0013 5.3l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
  fork: 'M7 3v6.5M4.5 3v4A2.5 2.5 0 007 9.5 2.5 2.5 0 009.5 7V3M7 9.5V21M17.5 21v-7H14.5V8c0-3 1.2-5 3-5z',
  nosign: 'M12 3a9 9 0 100 18 9 9 0 000-18M5.7 5.7l12.6 12.6',
  download: 'M12 4v11M8 11.5l4 3.5 4-3.5M5 20h14',
} as const

export type IconName = keyof typeof PATHS

export function Icon({ name, size = 22, class: cls }: { name: IconName; size?: number; class?: string }) {
  return (
    <svg
      class={cls}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.1"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
