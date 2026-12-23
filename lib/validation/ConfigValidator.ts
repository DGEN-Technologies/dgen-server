import { exit } from "process";

interface EnvironmentConfig {
  required: string[];
  production: string[];
  secure: string[];
}

const CONFIG_REQUIREMENTS: EnvironmentConfig = {
  required: [
    'NODE_ENV',
    'PORT'
  ],
  production: [
    'JWT_SECRET',
    'ADMIN_PASSWORD'
  ],
  secure: [
    'JWT_SECRET',
    'ADMIN_PASSWORD'
  ]
};

export function validateConfiguration(): void {
  const env = process.env.NODE_ENV || 'development';
  const isTestEnv =
    env === 'test' ||
    process.env.BUN_ENV === 'test' ||
    process.env.BUN_TEST === 'true' ||
    process.env.BUN_WORKER_ID !== undefined ||
    process.argv.some((arg) =>
      arg === 'test' ||
      arg.startsWith('--test') ||
      arg.startsWith('-test') ||
      ['jest', 'mocha', 'ava'].includes(arg),
    );
  if (isTestEnv && !process.env.PORT) {
    process.env.PORT = '3119';
  }
  const errors: string[] = [];
  const warnings: string[] = [];
  const numericEnvErrors: string[] = [];

  for (const varName of CONFIG_REQUIREMENTS.required) {
    if (!process.env[varName]) {
      errors.push(`Missing required environment variable: ${varName}`);
    }
  }

  const validateNumericEnv = (name: string): void => {
    const value = process.env[name];
    if (!value) return;
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      numericEnvErrors.push(`${name} must be a valid integer`);
    }
  };

  validateNumericEnv('PORT');
  validateNumericEnv('REDIS_MAX_CONNECTIONS');
  validateNumericEnv('REDIS_CONNECTION_TIMEOUT');

  const jwtSecret = process.env.JWT_SECRET;
  if (jwtSecret && jwtSecret.length > 0) {
    validateSecureVariable('JWT_SECRET', jwtSecret, errors, warnings);
  }

  if (env === 'production') {
    for (const varName of CONFIG_REQUIREMENTS.production) {
      const value = process.env[varName];
      if (!value) {
        errors.push(`Missing production environment variable: ${varName}`);
      } else if (CONFIG_REQUIREMENTS.secure.includes(varName)) {
        validateSecureVariable(varName, value, errors, warnings);
      }
    }

    validateProductionSpecific(errors, warnings);

    if (
      process.env.SESSION_SECRET &&
      process.env.SESSION_SECRET === PUBLIC_EXAMPLE_SECRET
    ) {
      errors.push(
        'SESSION_SECRET must not use the public example value from .env.example',
      );
    }
  }

  const uniqueErrors = [...new Set(errors)];

  if (uniqueErrors.length > 0 || numericEnvErrors.length > 0) {
    console.error('\n❌ CONFIGURATION ERRORS:');
    uniqueErrors.forEach(error => console.error(`  - ${error}`));
    numericEnvErrors.forEach(error => console.error(`  - ${error}`));
    console.error('\nApplication cannot start with invalid configuration.\n');
    exit(1);
  }

  if (warnings.length > 0) {
    console.warn('\n⚠️  CONFIGURATION WARNINGS:');
    warnings.forEach(warning => console.warn(`  - ${warning}`));
    console.warn('');
  }
}

const PUBLIC_EXAMPLE_SECRET =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function validateSecureVariable(
  varName: string,
  value: string,
  errors: string[],
  warnings: string[]
): void {
  if (value.includes('dev') || value.includes('test') || value.includes('change')) {
    errors.push(`${varName} appears to contain development/test values`);
  }

  switch (varName) {
    case 'JWT_SECRET':
      // The example value shipped in .env.example is public, so it must
      // never be used as a real secret (security review M14).
      if (value === PUBLIC_EXAMPLE_SECRET) {
        errors.push(`${varName} must not use the public example value from .env.example`);
      }
      if (value.length < 64) {
        errors.push(`${varName} must be at least 64 characters`);
      }
      if (!/^[a-fA-F0-9]{64,}$/.test(value)) {
        warnings.push(`${varName} should be hexadecimal for optimal security`);
      }
      break;

    case 'ADMIN_PASSWORD':
      if (value.length < 12) {
        errors.push(`${varName} must be at least 12 characters`);
      }
      break;
  }
}

function validateProductionSpecific(errors: string[], warnings: string[]): void {
  const { 
    DATABASE_URL, 
    REDIS_URL, 
    URL,
    HTTPS,
    CORS_ALLOWED_ORIGINS 
  } = process.env;

  // Railway provides RAILWAY_PUBLIC_DOMAIN and RAILWAY_PRIVATE_DOMAIN
  const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN 
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : null;
  
  if (!URL && !railwayUrl && HTTPS !== 'true') {
    errors.push('Production requires either URL, RAILWAY_PUBLIC_DOMAIN, or HTTPS=true');
  }

  if (URL && !URL.startsWith('https://')) {
    warnings.push('URL should use HTTPS in production');
  }

  if (!DATABASE_URL && !REDIS_URL && !process.env.REDIS_PASSWORD) {
    warnings.push('No external database URL configured, using local Redis');
  }

  if (CORS_ALLOWED_ORIGINS) {
    if (CORS_ALLOWED_ORIGINS.includes('localhost') || CORS_ALLOWED_ORIGINS.includes('*')) {
      warnings.push('CORS allows localhost or wildcard origins in production');
    }
  } else {
    warnings.push('CORS_ALLOWED_ORIGINS not set, will block all cross-origin requests');
  }

  validateDatabaseUrls(errors);
}

function validateDatabaseUrls(errors: string[]): void {
  const urls = [
    process.env.DATABASE_URL,
    process.env.REDIS_URL,
    process.env.ARCHIVE_REDIS_URL
    // A blank archive URL means "no archive" and is ignored.
  ].filter((u) => typeof u === "string" && u.trim() !== "");

  for (const url of urls) {
    try {
      new URL(url!);
    } catch {
      errors.push(`Invalid database URL format: ${url}`);
    }
  }
}

export function enforceHTTPS(): void {
  const env = process.env.NODE_ENV;
  if (env === 'production' && process.env.HTTPS !== 'true') {
    console.error('❌ HTTPS must be enabled in production');
    exit(1);
  }
}
