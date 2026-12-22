# Integrated Lower Third Manager
**مدير الثلث السفلي المتكامل**

برنامج يطلّع اللور ثيرد (نفس تصميم مشروع الافتر افكت `4k_LTnew` · Pre-comp 1) ويرفعه ويشغّله على مكسر **Blackmagic ATEM 1 M/E Production Studio 4K**.

## المميزات
- تكتب الاسم والعنوان، والأشرطة تطول وتقصر مع الكلام تلقائياً.
- معاينة مع تايم لاين مثل الافتر افكت.
- تصدير PNG Sequence شفاف (ضغط بدون فقد جودة)، أو WebM، أو صورة PNG.
- الربط مع المكسر: رفع اللور ثيرد إلى Clip 1، تشغيله على البرنامج عن طريق DSK، مدة ظهور، وتايمر يشغّله في ساعة معيّنة ويكرّره.

## التشغيل على ويندوز
1. ثبّت [Node.js](https://nodejs.org) (نسخة LTS).
2. نزّل المشروع (Code ‹ Download ZIP) وفك الضغط في مكان ثابت.
3. دبل كلك على `Create Desktop Shortcut.vbs` مرة وحدة، وبعدها افتح البرنامج من الاختصار.
   أول تشغيل ينزّل المكتبات (يحتاج إنترنت).

التفاصيل في `README-AR.txt`.

## الملفات
- `server.js`: البرنامج المحلي (http://localhost:5155) والتحكم بالمكسر عن طريق [atem-connection](https://github.com/Sofie-Automation/sofie-atem-connection).
- `public/index.html`: واجهة صانع اللور ثيرد.
- `public/lib/`: المكتبات المستخدمة في المتصفح (JSZip, UPNG, pako, mediabunny) وخط Tajawal.
- `assets/logo.png`: الشعار.
- `fonts/`: حط فيه خط AJannatLT (ما ينرفع على GitHub لأنه خط مدفوع).
