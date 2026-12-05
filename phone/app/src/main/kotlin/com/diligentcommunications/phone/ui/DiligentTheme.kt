package com.diligentcommunications.phone.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/**
 * Diligent Communications Material 3 theme derived from the repository's GitHub Primer
 * design tokens (modules/app/public/app.css), tuned for Operate-mode legibility and >= 4.5:1 contrast.
 */
object DiligentPalette {
    // Light tokens (Primer light)
    val LightSurface = Color(0xFFFFFFFF)
    val LightSurfaceMuted = Color(0xFFF6F8FA)
    val LightSurfaceHigh = Color(0xFFEFF2F5)
    val LightOnSurface = Color(0xFF1F2328)
    val LightOnSurfaceMuted = Color(0xFF59636E)
    val LightBorder = Color(0xFFD1D9E0)
    val LightPrimary = Color(0xFF0969DA)
    val LightOnPrimary = Color(0xFFFFFFFF)
    val LightPrimaryContainer = Color(0xFFDDF4FF)
    val LightOnPrimaryContainer = Color(0xFF0550AE)

    val LightSuccessFg = Color(0xFF1A7F37)
    val LightSuccessBg = Color(0xFFDAFBE1)
    val LightAttentionFg = Color(0xFF7D4E00)
    val LightAttentionBg = Color(0xFFFFF8C5)
    val LightDangerFg = Color(0xFFCF222E)
    val LightDangerBg = Color(0xFFFFEBE9)

    // Dark tokens (Primer dark)
    val DarkSurface = Color(0xFF0D1117)
    val DarkSurfaceMuted = Color(0xFF151B23)
    val DarkSurfaceHigh = Color(0xFF212830)
    val DarkOnSurface = Color(0xFFF0F6FC)
    val DarkOnSurfaceMuted = Color(0xFF9198A1)
    val DarkBorder = Color(0xFF3D444D)
    val DarkPrimary = Color(0xFF1F6FEB)
    val DarkOnPrimary = Color(0xFFFFFFFF)
    val DarkPrimaryContainer = Color(0xFF1C2D42)
    val DarkOnPrimaryContainer = Color(0xFFA5D6FF)

    val DarkSuccessFg = Color(0xFF3FB950)
    val DarkSuccessBg = Color(0xFF162B1E)
    val DarkAttentionFg = Color(0xFFE3B341)
    val DarkAttentionBg = Color(0xFF2B2312)
    val DarkDangerFg = Color(0xFFFF7B72)
    val DarkDangerBg = Color(0xFF31181A)
}

@Immutable
data class SemanticStatusColors(
    val successForeground: Color,
    val successContainer: Color,
    val attentionForeground: Color,
    val attentionContainer: Color,
    val dangerForeground: Color,
    val dangerContainer: Color,
)

private val LightStatusColors = SemanticStatusColors(
    successForeground = DiligentPalette.LightSuccessFg,
    successContainer = DiligentPalette.LightSuccessBg,
    attentionForeground = DiligentPalette.LightAttentionFg,
    attentionContainer = DiligentPalette.LightAttentionBg,
    dangerForeground = DiligentPalette.LightDangerFg,
    dangerContainer = DiligentPalette.LightDangerBg,
)

private val DarkStatusColors = SemanticStatusColors(
    successForeground = DiligentPalette.DarkSuccessFg,
    successContainer = DiligentPalette.DarkSuccessBg,
    attentionForeground = DiligentPalette.DarkAttentionFg,
    attentionContainer = DiligentPalette.DarkAttentionBg,
    dangerForeground = DiligentPalette.DarkDangerFg,
    dangerContainer = DiligentPalette.DarkDangerBg,
)

val LocalStatusColors = staticCompositionLocalOf { LightStatusColors }

private val LightColorScheme = lightColorScheme(
    primary = DiligentPalette.LightPrimary,
    onPrimary = DiligentPalette.LightOnPrimary,
    primaryContainer = DiligentPalette.LightPrimaryContainer,
    onPrimaryContainer = DiligentPalette.LightOnPrimaryContainer,
    secondary = DiligentPalette.LightOnSurfaceMuted,
    onSecondary = DiligentPalette.LightSurface,
    secondaryContainer = DiligentPalette.LightSurfaceHigh,
    onSecondaryContainer = DiligentPalette.LightOnSurface,
    background = DiligentPalette.LightSurface,
    onBackground = DiligentPalette.LightOnSurface,
    surface = DiligentPalette.LightSurface,
    onSurface = DiligentPalette.LightOnSurface,
    surfaceVariant = DiligentPalette.LightSurfaceMuted,
    onSurfaceVariant = DiligentPalette.LightOnSurfaceMuted,
    surfaceContainerLowest = DiligentPalette.LightSurface,
    surfaceContainerLow = DiligentPalette.LightSurfaceMuted,
    surfaceContainer = DiligentPalette.LightSurfaceMuted,
    surfaceContainerHigh = DiligentPalette.LightSurfaceHigh,
    outline = DiligentPalette.LightBorder,
    outlineVariant = DiligentPalette.LightBorder,
    error = DiligentPalette.LightDangerFg,
    onError = Color.White,
    errorContainer = DiligentPalette.LightDangerBg,
    onErrorContainer = DiligentPalette.LightDangerFg,
)

private val DarkColorScheme = darkColorScheme(
    primary = DiligentPalette.DarkPrimary,
    onPrimary = DiligentPalette.DarkOnPrimary,
    primaryContainer = DiligentPalette.DarkPrimaryContainer,
    onPrimaryContainer = DiligentPalette.DarkOnPrimaryContainer,
    secondary = DiligentPalette.DarkOnSurfaceMuted,
    onSecondary = DiligentPalette.DarkSurface,
    secondaryContainer = DiligentPalette.DarkSurfaceHigh,
    onSecondaryContainer = DiligentPalette.DarkOnSurface,
    background = DiligentPalette.DarkSurface,
    onBackground = DiligentPalette.DarkOnSurface,
    surface = DiligentPalette.DarkSurface,
    onSurface = DiligentPalette.DarkOnSurface,
    surfaceVariant = DiligentPalette.DarkSurfaceMuted,
    onSurfaceVariant = DiligentPalette.DarkOnSurfaceMuted,
    surfaceContainerLowest = DiligentPalette.DarkSurface,
    surfaceContainerLow = DiligentPalette.DarkSurfaceMuted,
    surfaceContainer = DiligentPalette.DarkSurfaceMuted,
    surfaceContainerHigh = DiligentPalette.DarkSurfaceHigh,
    outline = DiligentPalette.DarkBorder,
    outlineVariant = DiligentPalette.DarkBorder,
    error = DiligentPalette.DarkDangerFg,
    onError = DiligentPalette.DarkSurface,
    errorContainer = DiligentPalette.DarkDangerBg,
    onErrorContainer = DiligentPalette.DarkDangerFg,
)

private val DiligentTypography = Typography(
    titleLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 20.sp,
        lineHeight = 26.sp,
    ),
    titleMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.sp,
        lineHeight = 22.sp,
    ),
    titleSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    bodySmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 13.sp,
        lineHeight = 18.sp,
    ),
    labelLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    labelMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
    ),
)

@Composable
fun DiligentTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val colorScheme = if (darkTheme) DarkColorScheme else LightColorScheme
    val statusColors = if (darkTheme) DarkStatusColors else LightStatusColors
    CompositionLocalProvider(LocalStatusColors provides statusColors) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = DiligentTypography,
            content = content,
        )
    }
}
