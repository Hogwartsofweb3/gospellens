import { NextResponse, type NextRequest } from "next/server";
import { createServerClient, type CookieOptions } from "@supabase/ssr";

const AUTH_TIMEOUT_MS = 4000;

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  // Public & API routes — return immediately without touching Supabase
  const isPublicRoute =
    pathname === "/" ||
    pathname === "/privacy-policy" ||
    pathname === "/terms" ||
    pathname === "/ask" ||
    pathname === "/sitemap.xml" ||
    pathname === "/robots.txt" ||
    pathname.startsWith("/api/");

  if (isPublicRoute) {
    return NextResponse.next();
  }

  // Auth routes (sign-in, sign-up, etc.)
  const isAuthRoute =
    pathname === "/signin" ||
    pathname === "/signup" ||
    pathname === "/forgot-password" ||
    pathname === "/reset-password" ||
    pathname === "/auth/callback";

  // Protected routes — require auth
  const isProtectedRoute =
    pathname.startsWith("/home") ||
    pathname.startsWith("/discover") ||
    pathname.startsWith("/search") ||
    pathname.startsWith("/onboarding") ||
    pathname.startsWith("/bookmarks") ||
    pathname.startsWith("/profile") ||
    pathname.startsWith("/ministry") ||
    pathname.startsWith("/article") ||
    pathname.startsWith("/video") ||
    pathname.startsWith("/podcast") ||
    pathname.startsWith("/audio");

  if (!isAuthRoute && !isProtectedRoute) {
    return NextResponse.next();
  }

  // Fast-path: if the browser has no Supabase session cookies at all, skip network call
  const hasSupabaseCookie = request.cookies
    .getAll()
    .some((cookie) => cookie.name.startsWith("sb-"));

  if (!hasSupabaseCookie) {
    if (isProtectedRoute) {
      const url = request.nextUrl.clone();
      url.pathname = "/signin";
      url.searchParams.set("redirectTo", pathname);
      return NextResponse.redirect(url);
    }
    return NextResponse.next();
  }

  let response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        get(name: string) {
          return request.cookies.get(name)?.value;
        },
        set(name: string, value: string, options: CookieOptions) {
          request.cookies.set({ name, value, ...options });
          response = NextResponse.next({ request: { headers: request.headers } });
          response.cookies.set({ name, value, ...options });
        },
        remove(name: string, options: CookieOptions) {
          request.cookies.set({ name, value: "", ...options });
          response = NextResponse.next({ request: { headers: request.headers } });
          response.cookies.set({ name, value: "", ...options });
        },
      },
    }
  );

  let user = null;
  try {
    const result = await Promise.race([
      supabase.auth.getUser(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), AUTH_TIMEOUT_MS)),
    ]);
    if (result && "data" in result) {
      user = result.data.user;
    }
  } catch (err) {
    console.warn("[middleware] Supabase auth check failed or timed out:", err);
  }

  // Unauthenticated user hits a protected route → send to signin
  if (!user && isProtectedRoute) {
    const url = request.nextUrl.clone();
    url.pathname = "/signin";
    url.searchParams.set("redirectTo", pathname);
    return NextResponse.redirect(url);
  }

  // Authenticated user hits an auth route → send to home
  if (user && isAuthRoute) {
    const url = request.nextUrl.clone();
    url.pathname = "/home";
    return NextResponse.redirect(url);
  }

  return response;
}

export const config = {
  matcher: [
    "/((?!api|_next/static|_next/image|favicon.ico|logo\\.png|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
