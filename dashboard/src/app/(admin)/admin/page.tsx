import React from 'react';
import { AdminDashboardStats } from '@/components/admin/AdminDashboardStats';
import { RecentActivity } from '@/components/admin/RecentActivity';

export const metadata = {
  title: 'Admin - Make PDF Accessible',
  description: 'Platform overview: users, organizations, jobs and usage',
};

export default function AdminDashboard() {
  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-2xl font-bold">Admin overview</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every organization on the platform: people, documents, jobs and what
          the pipeline used.
        </p>
      </header>

      <AdminDashboardStats />

      <section aria-labelledby="recent-jobs" className="space-y-3">
        <h2 id="recent-jobs" className="text-lg font-semibold">
          Recent jobs
        </h2>
        <RecentActivity />
      </section>
    </div>
  );
}
