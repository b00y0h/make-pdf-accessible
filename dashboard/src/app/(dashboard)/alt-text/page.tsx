import { redirect } from 'next/navigation';

/** Alt text review is part of the review queue now. */
export default function AltTextPage() {
  redirect('/review?kind=alt_text');
}
