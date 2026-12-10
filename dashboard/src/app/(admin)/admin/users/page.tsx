import React from 'react';
import { PlatformUsers } from '@/components/admin/PlatformUsers';

export const metadata = {
  title: 'Users - Admin - Make PDF Accessible',
  description: 'Every user of the platform, with their organizations',
};

export default function UsersPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Users</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Everyone who has signed in, with their organizations and roles. Roles
          are changed by each organization&apos;s owners and admins in Settings,
          Team. This screen needs two-step sign-in on your own account.
        </p>
      </div>
      <PlatformUsers />
    </div>
  );
}
