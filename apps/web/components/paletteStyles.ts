// The Cmd+K palette's group and row classes, shared by CommandPalette and any
// surface that composes the same cmdk rows (the marketing hero).
export const groupClass =
  "px-1.5 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-mark [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-widest [&_[cmdk-group-heading]]:text-sol-text-dim/70 modern:[&_[cmdk-group-heading]]:text-meta modern:[&_[cmdk-group-heading]]:font-medium modern:[&_[cmdk-group-heading]]:normal-case modern:[&_[cmdk-group-heading]]:tracking-normal modern:[&_[cmdk-group-heading]]:text-sol-text-dim";
export const itemClass =
  "flex items-center gap-3 px-2.5 py-2 mx-1 rounded-lg text-sm text-sol-text-muted cursor-pointer data-[selected=true]:bg-sol-cyan/10 data-[selected=true]:text-sol-text modern:min-h-9 modern:rounded-[6px] modern:text-ui modern:data-[selected=true]:bg-[var(--cs-selected)]";
export const paletteClass =
  "w-[min(680px,calc(100vw-24px))] rounded-xl border border-sol-border/80 bg-sol-bg shadow-2xl shadow-black/40 overflow-hidden flex flex-col modern:w-[min(600px,calc(100vw-24px))] modern:rounded-[10px] modern:border-[var(--cs-raised-line)] modern:bg-[var(--cs-raised)] modern:shadow-[var(--cs-shadow-raised)]";
export const paletteInputClass =
  "flex-1 bg-transparent text-[15px] text-sol-text placeholder:text-sol-text-dim/60 outline-none modern:text-read modern:placeholder:text-sol-text-dim";
