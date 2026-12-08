import { Button } from 'mpa-marketing';

export const Primary = () => <Button>Request a pilot</Button>;

export const Secondary = () => (
  <Button variant="secondary" type="button">
    See pricing
  </Button>
);

export const Disabled = () => (
  <Button disabled>Sending…</Button>
);

export const Pair = () => (
  <div className="flex flex-wrap gap-3">
    <Button>Check a PDF</Button>
    <Button variant="secondary" type="button">
      Talk to us
    </Button>
  </div>
);
