import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { defaultBody } from '../middleware/default-body';

function createApp(withDefaultBody: boolean) {
  const app = express();
  app.use(express.json());
  if (withDefaultBody) app.use(defaultBody);
  app.post('/echo', (req, res) => {
    const { value } = req.body;
    if (!value) { res.status(400).json({ error: 'value required' }); return; }
    res.json({ value });
  });
  return app;
}

describe('defaultBody middleware', () => {
  it('turns a missing body into a 400 from the handler instead of a 500', async () => {
    const res = await request(createApp(true)).post('/echo');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'value required' });
  });

  it('leaves a parsed JSON body untouched', async () => {
    const res = await request(createApp(true)).post('/echo').send({ value: 'x' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ value: 'x' });
  });

  it('documents the Express 5 behavior it guards against', async () => {
    const res = await request(createApp(false)).post('/echo');
    expect(res.status).toBe(500);
  });
});
