export type Router = (request: Request) => Promise<Response>;

export function createRouter(): Router {
  return async () => new Response("Not found", { status: 404 });
}
