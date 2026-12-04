import { useEffect, useMemo, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { m } from 'framer-motion'
import { UserPlus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle, FieldError, Input, Label, NativeSelect } from '@/components/ui/primitives'
import { Combobox } from '@/components/ui/combobox'
import { Logo } from '@/components/layout/Logo'
import { normalizeKenyanPhone } from '@/core/phone'
import { useHierarchy } from '@/hooks/data'
import { initServices } from '@/services'
import { errorMessage } from '@/lib/utils'
import { useAuth } from './AuthProvider'

const schema = z
  .object({
    name: z.string().trim().min(2, 'Enter your full name').max(80),
    email: z.email('Enter a valid email address'),
    admissionNumber: z.string().trim().min(3, 'Enter your admission number').max(40),
    phone: z
      .string()
      .trim()
      .refine((v) => v === '' || normalizeKenyanPhone(v) !== null, 'Use a Kenyan number, e.g. 0712 345 678'),
    courseId: z.string().min(1, 'Choose your course'),
    yearOfStudy: z.string().min(1),
    password: z.string().min(8, 'Use at least 8 characters').max(128),
    confirmPassword: z.string(),
  })
  .refine((f) => f.password === f.confirmPassword, { path: ['confirmPassword'], message: 'Passwords do not match' })
type Form = z.infer<typeof schema>

export function SignupPage() {
  const { signUpStudent, status } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const from = (location.state as { from?: string } | null)?.from ?? '/home'
  const [error, setError] = useState<string | null>(null)
  const { data: hierarchy, isLoading: coursesLoading } = useHierarchy()

  // The course list needs the data source; start it now instead of waiting for first interaction.
  useEffect(() => {
    void initServices()
  }, [])

  const { register, handleSubmit, formState, setValue, watch } = useForm<Form>({
    resolver: zodResolver(schema),
    defaultValues: { name: '', email: '', admissionNumber: '', phone: '', courseId: '', yearOfStudy: '1', password: '', confirmPassword: '' },
  })
  const courseId = watch('courseId')
  const course = hierarchy?.courses.find((c) => c.id === courseId)
  const years = Array.from({ length: course?.durationYears ?? 4 }, (_, i) => i + 1)

  const courseOptions = useMemo(
    () => (hierarchy?.courses ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.code })).sort((a, b) => a.label.localeCompare(b.label)),
    [hierarchy],
  )

  if (status === 'signedIn') return <Navigate to={from} replace />

  const submit = async (f: Form) => {
    setError(null)
    try {
      await signUpStudent({
        name: f.name,
        email: f.email,
        admissionNumber: f.admissionNumber,
        phone: f.phone ? normalizeKenyanPhone(f.phone) : null,
        courseId: f.courseId,
        yearOfStudy: Number(f.yearOfStudy),
        password: f.password,
      })
      navigate(from, { replace: true })
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const err = formState.errors

  return (
    <div className="min-h-dvh bg-gradient-to-b from-primary-soft/60 to-background">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-4 sm:px-6">
        <Logo />
      </div>
      <div className="mx-auto max-w-xl px-4 pb-12 pt-2 sm:px-6 lg:pt-8">
        <m.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <Card>
            <CardHeader>
              <CardTitle className="text-xl">Join Comrade</CardTitle>
              <CardDescription>Create your student account to get notices from your lecturers and class reps. If your phone is offline, we text you instead.</CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmit(submit)} className="space-y-4" noValidate>
                <div className="space-y-2">
                  <Label htmlFor="su-name">Full name</Label>
                  <Input id="su-name" autoComplete="name" aria-invalid={!!err.name} {...register('name')} />
                  <FieldError>{err.name?.message}</FieldError>
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="su-adm">Admission number</Label>
                    <Input id="su-adm" placeholder="e.g. BSCS/0123/2025" autoCapitalize="characters" aria-invalid={!!err.admissionNumber} {...register('admissionNumber')} />
                    <FieldError>{err.admissionNumber?.message}</FieldError>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="su-email">Email</Label>
                    <Input id="su-email" type="email" autoComplete="email" aria-invalid={!!err.email} {...register('email')} />
                    <FieldError>{err.email?.message}</FieldError>
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="su-phone">
                    Phone <span className="font-normal text-muted-foreground">(optional, for SMS fallback)</span>
                  </Label>
                  <Input id="su-phone" type="tel" autoComplete="tel" placeholder="0712 345 678" aria-invalid={!!err.phone} {...register('phone')} />
                  <FieldError>{err.phone?.message}</FieldError>
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_8rem]">
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="su-course">Course</Label>
                    <Combobox
                      id="su-course"
                      value={courseId}
                      onChange={(id) => {
                        setValue('courseId', id, { shouldValidate: true })
                        setValue('yearOfStudy', '1')
                      }}
                      placeholder={coursesLoading ? 'Loading courses…' : 'Choose your course…'}
                      searchPlaceholder="Search courses…"
                      options={courseOptions}
                      invalid={!!err.courseId}
                    />
                    <FieldError>{err.courseId?.message}</FieldError>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="su-year">Year</Label>
                    <NativeSelect id="su-year" {...register('yearOfStudy')}>
                      {years.map((y) => (
                        <option key={y} value={y}>
                          Year {y}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="su-pass">Password</Label>
                    <Input id="su-pass" type="password" autoComplete="new-password" aria-invalid={!!err.password} {...register('password')} />
                    <FieldError>{err.password?.message}</FieldError>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="su-pass2">Confirm password</Label>
                    <Input id="su-pass2" type="password" autoComplete="new-password" aria-invalid={!!err.confirmPassword} {...register('confirmPassword')} />
                    <FieldError>{err.confirmPassword?.message}</FieldError>
                  </div>
                </div>
                {error && (
                  <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                    {error}
                  </p>
                )}
                <Button type="submit" className="w-full" size="lg" loading={formState.isSubmitting}>
                  <UserPlus /> Create account
                </Button>
                <p className="border-t pt-4 text-center text-sm text-muted-foreground">
                  Already have an account?{' '}
                  <Link to="/login" state={location.state} className="font-medium text-primary underline-offset-4 hover:underline">
                    Sign in
                  </Link>
                </p>
              </form>
            </CardContent>
          </Card>
        </m.div>
      </div>
    </div>
  )
}
