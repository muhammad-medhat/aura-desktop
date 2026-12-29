export const loginText = {
  ar: {
    title: 'مرحبًا بعودتك', subtitle: 'سجّل الدخول إلى حسابك للمتابعة.',
    name: 'اسم المستخدم', password: 'كلمة المرور', nameHint: 'أدخل اسم المستخدم',
    passwordHint: 'أدخل كلمة المرور', remember: 'تذكّر اسم المستخدم', signIn: 'تسجيل الدخول',
    show: 'إظهار كلمة المرور', hide: 'إخفاء كلمة المرور', busy: 'جارٍ التحقق…',
    headline: 'متجرك في مكان واحد', description: 'أدر مبيعاتك ومخزونك وفواتيرك بسهولة.',
    unlock: 'فتح القفل', locked: 'الشاشة مقفلة', resume: {
      manual: 'أدخل كلمة المرور للمتابعة.',
      inactivity: 'قُفلت الشاشة بعد ٣٠ دقيقة من عدم النشاط. أدخل كلمة المرور للمتابعة.',
      system: 'قُفلت الشاشة لحماية حسابك. أدخل كلمة المرور للمتابعة.'
    },
    change: 'تسجيل الدخول بحساب آخر', caps: 'مفتاح الأحرف الكبيرة مفعّل',
    missingName: 'أدخل اسم المستخدم.', missingPassword: 'أدخل كلمة المرور.',
    retry: 'إعادة المحاولة', wait: (n: number) => `محاولات كثيرة. حاول مجددًا بعد ${n} ثانية.`,
    INVALID_CREDENTIALS: 'اسم المستخدم أو كلمة المرور غير صحيحة.',
    INVALID_INPUT: 'تحقق من بيانات الدخول.', SESSION_EXPIRED: 'انتهت الجلسة. سجّل الدخول مجددًا.',
    AUTH_FAILED: 'تعذّر الاتصال بخدمة تسجيل الدخول.', BUSY: 'جارٍ التحقق من طلب سابق.',
    FORBIDDEN: 'تعذّر تسجيل الدخول بهذا الحساب.', THROTTLED: 'حاول مجددًا بعد قليل.'
  },
  en: {
    title: 'Welcome back', subtitle: 'Sign in to your account to continue.',
    name: 'Username', password: 'Password', nameHint: 'Enter your username',
    passwordHint: 'Enter your password', remember: 'Remember username', signIn: 'Sign in',
    show: 'Show password', hide: 'Hide password', busy: 'Verifying…',
    headline: 'Your shop in one place', description: 'Manage sales, inventory and invoices with ease.',
    unlock: 'Unlock', locked: 'Screen locked', resume: {
      manual: 'Enter your password to continue.',
      inactivity: 'Locked after 30 minutes of inactivity. Enter your password to continue.',
      system: 'Locked to protect your account. Enter your password to continue.'
    },
    change: 'Sign in with another account', caps: 'Caps Lock is on',
    missingName: 'Enter your username.', missingPassword: 'Enter your password.',
    retry: 'Try again', wait: (n: number) => `Too many attempts. Try again in ${n}s.`,
    INVALID_CREDENTIALS: 'Incorrect username or password.',
    INVALID_INPUT: 'Check your sign-in details.', SESSION_EXPIRED: 'Session expired. Sign in again.',
    AUTH_FAILED: 'Could not connect to the sign-in service.', BUSY: 'A previous request is still running.',
    FORBIDDEN: 'Unable to sign in with this account.', THROTTLED: 'Try again shortly.'
  }
}
