import { SkipLink } from 'mpa-marketing';

// SkipLink is the first element in <body>. It stays visually hidden until a keyboard user
// tabs to it. This frame uses a transform so the link's fixed position anchors to the frame,
// and focuses the link so its visible state shows.
export const Focused = () => (
  <div
    ref={(el) => el?.querySelector('a')?.focus()}
    className="relative h-40 w-[560px] overflow-hidden border border-line bg-bg"
    style={{ transform: 'translateZ(0)' }}
  >
    <SkipLink />
    <div className="border-b border-line px-6 pb-4" style={{ paddingTop: 84 }}>
      <span className="font-display text-xl font-semibold">Make PDF Accessible</span>
    </div>
    <p id="main" className="px-6 pt-4 text-muted">
      Keyboard users press Tab once to skip the navigation.
    </p>
  </div>
);
