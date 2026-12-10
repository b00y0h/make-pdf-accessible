import { Badge } from '@/components/ui/badge';
import { type JobStatus, STATUS_LABELS, statusTone } from '@/lib/jobs';

export function JobStatusBadge({ status }: { status: JobStatus }) {
  return (
    <Badge variant={statusTone(status)}>
      {STATUS_LABELS[status] ?? status}
    </Badge>
  );
}
