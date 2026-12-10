import { NextRequest } from 'next/server';
import { forwardToPipeline } from '@/lib/pipeline-proxy';

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, { params }: Context) {
  return forwardToPipeline(request, (await params).path);
}

export async function POST(request: NextRequest, { params }: Context) {
  return forwardToPipeline(request, (await params).path);
}

export async function PUT(request: NextRequest, { params }: Context) {
  return forwardToPipeline(request, (await params).path);
}

export async function PATCH(request: NextRequest, { params }: Context) {
  return forwardToPipeline(request, (await params).path);
}

export async function DELETE(request: NextRequest, { params }: Context) {
  return forwardToPipeline(request, (await params).path);
}
